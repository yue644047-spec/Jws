# Jws 独立硬件实时录音与电脑同步方案

> 更新日期：2026-12-06  
> 目标：把录音采集与存储彻底从手机操作系统（纯血鸿蒙 / 安卓）的沙箱和后台限制中独立出来，由**独立可控的硬件/网关节点**采集语音与通话音频，以 **2 秒分片 + 本地防丢队列 + 持久化 ACK** 实时同步到电脑端 **Jws Hub（`:7788`）**，进而驱动本地转写（ASR）、事项提取、CalDAV 日程同步与 **「天璇」语音总控**。

---

## 1. 总体架构与端到端数据流

```mermaid
flowchart LR
  subgraph Hardware["独立硬件采集层（脱离手机沙箱）"]
    Pi["方案 A：树莓派 Zero 2 W 蓝牙 HFP 通话网关\nPipeWire + BlueZ (16kHz 双声道自己/对方分离)"]
    ESP["方案 B：ESP32-S3 随身录音吊坠\nINMP441 I2S 麦 + TF 卡缓冲 + Wi-Fi/4G"]
    PC["方案 C：本机/副机采集客户端\nscripts/audio-bridge/audio-sync-client.mjs"]
  end

  subgraph Sync["实时分片与防丢同步协议"]
    Spool["本地防丢 Spool 队列\n先落盘 chunks/<seq>.bin → 收到 Hub ACK 才删"]
  end

  subgraph Hub["常开 Windows 电脑 · Jws Hub (:7788)"]
    API["AudioIngestService\n/api/audio/sessions/*"]
    Merge["无依赖自动合成\npcm16 → 44B RIFF WAV / 其他编码直拼"]
    ASR["本地 ASR Worker\nSherpa-ONNX SenseVoice / faster-whisper"]
    Route["Store 归档 (kind: voice)\n+ AssistantService 抽日程待办\n+ 天璇唤醒词路由 handleUnifiedCommand"]
  end

  Pi -->|"parec PCM16 stdin"| PC
  PC --> Spool
  ESP -->|"HTTP octet-stream / JSON"| Spool
  Spool -->|"POST /api/audio/sessions/:id/chunks (含 SHA-256)"| API
  API -->|"POST .../finish"| Merge --> ASR
  ASR -->|"POST .../transcript"| Route
```

### 核心工程保证
1. **断网/重启不丢录音**：客户端先把每个 2 秒分片写进本地 `spool`（或 TF 卡），只有收到电脑 Hub 的 `accepted: true && seq` 确认（服务端先 `atomicWrite` 落盘 `chunks/<seq6>.bin` 和 `meta.json` 才回 ACK）后才删除本地分片。
2. **原生二进制直传（零 Base64 膨胀）**：ESP32-S3 / 树莓派直接发 `Content-Type: application/octet-stream` 原始二进制分片，省掉 33% Base64 流量与嵌入式内存开销；同时也兼容 `application/json`（`dataBase64`）给鸿蒙/Web 端使用。
3. **无外部依赖自动封装 WAV**：对于 `codec: "pcm16"`，`POST /api/audio/sessions/:id/finish` 会在电脑端纯用 Node.js 拼出标准 44 字节 RIFF/WAVE 头生成 `full.wav`，不强依赖 `ffmpeg`。
4. **服务端自恢复**：`hub/data/audio/sessions/<id>/meta.json` 为唯一事实来源；即使派生索引 `sessions.json` 丢失，Hub 重启会自动重建全部会话与 `ackSeq`。

---

## 2. 两条硬件落地路线（BOM 清单与接线）

### 路线 A：桌面 / 车内全自动通话录音桥（树莓派 Zero 2 W，约 ¥180–250）

把树莓派伪装成你华为手机的「蓝牙通话免提设备（HFP Hands-Free）」：来电时音频经标准蓝牙 HFP 协议流经树莓派，**彻底不碰手机文件系统与通话权限**，且能把**自己麦克风与对方通话声分成双声道**，转写时天然区分说话人。

| 物料 | 规格建议 | 参考预算 | 用途 |
| --- | --- | --- | --- |
| **主控板** | Raspberry Pi Zero 2 W（带排针/带 Wi-Fi+BT） | ~¥120 | 运行 64-bit Raspberry Pi OS Lite + PipeWire + Node.js |
| **电源与存储** | 5V/2.5A 电源 + 32GB A1 MicroSD 卡 | ~¥45 | 7×24 常驻供电与本地离线 Spool 缓冲 |
| **可选 USB 蓝牙适配器** | 免驱 CSR8510 / RTL8761B USB Bluetooth 5.x Dongle + OTG 线 | ~¥35 | 当板载 Wi-Fi/BT 共存出现卡顿时，独立蓝牙射频抗干扰 |
| **可选外置麦/声卡** | 免驱 USB 领夹麦或微型 USB 声卡（配耳机口） | ~¥30 | 桌面免提通话或直连桌面有线麦 |

#### 树莓派部署命令（Raspberry Pi OS Lite 64-bit / Bookworm）
```bash
# 1. 安装 BlueZ、PipeWire、WirePlumber 与 Node.js（Node 20+）
sudo apt update && sudo apt install -y bluez pipewire wireplumber libspa-0.2-bluetooth pipewire-audio-client-libraries pipewire-pulse pulseaudio-utils nodejs

# 2. 开启蓝牙与无头用户态音频常驻
sudo systemctl enable --now bluetooth
sudo loginctl enable-linger $(whoami)
systemctl --user enable --now pipewire pipewire-pulse wireplumber

# 3. 蓝牙配对华为手机（一次性）
bluetoothctl
# 在交互界面执行：power on -> discoverable on -> pairable on
# 手机连接后执行：trust <手机蓝牙MAC>

# 4. 查看 HFP 音频源节点 ID
wpctl status

# 5. 将通话实时 PCM16 音频流直接管道接入 Jws 同步客户端
parec --format=s16le --rate=16000 --channels=2 -d <HFP_SOURCE_ID> | \
  node /opt/jws/scripts/audio-bridge/audio-sync-client.mjs \
    --stdin \
    --hub http://<电脑局域网IP>:7788 \
    --token <hub/config.json中的token> \
    --source pi-hfp \
    --mode call \
    --codec pcm16 \
    --sample-rate 16000 \
    --channels 2 \
    --chunk-ms 2000
```

---

### 路线 B：全天候随身录音吊坠（ESP32-S3 + INMP441，约 ¥80–180）

脱离电脑与手机独立工作：随身携带录会议、随口喊「天璇」，有 Wi-Fi（或配 4G Cat.1 模组）即实时流式推给电脑；进电梯/地库断网则先写 TF 卡，连网自动按序补传。

| 物料 | 规格建议 | 参考预算 | 用途 |
| --- | --- | --- | --- |
| **主控板** | ESP32-S3-Zero / ESP32-S3 SuperMini（带 PSRAM 优先） | ~¥22 | 双核 MCU + Wi-Fi + DMA I2S + FreeRTOS 分核采集/上传 |
| **数字硅麦** | INMP441 I2S 全向 MEMS 麦克风模块 | ~¥8 | 直接输出 24-bit 数字 PCM，抗干扰远胜模拟麦 |
| **本地防丢存储** | MicroSD (TF) 卡槽模块 + 16GB TF 卡（SPI 接口） | ~¥15 | 断网离线缓冲，收到 Hub ACK 后删片 |
| **电池与电源** | 3.7V 600–1000mAh 锂电池 + TP4056 充放电板（或一体板） | ~¥20 | 随身连续供电 |
| **物理交互** | 轻触开关 + WS2812/LED 状态灯 | ~¥3 | 一键启停/按住喊「天璇」、红绿灯指示同步状态 |
| **可选 4G 联网** | 合宙 Air780E 4G Cat.1 串口模组 + 物联网卡 | ~¥45 | 户外无 Wi-Fi 时走公网 HTTPS 直连 Hub |

#### INMP441 ↔ ESP32-S3 建议接线
| INMP441 引脚 | ESP32-S3 引脚 | 说明 |
| --- | --- | --- |
| `VDD` | `3.3V` | 仅接 3.3V（勿接 5V） |
| `GND` | `GND` | 共地 |
| `SD` | `GPIO 4` | I2S 串行数据输入 |
| `SCK` | `GPIO 5` | I2S 位时钟 BCLK |
| `WS` | `GPIO 6` | I2S 声道帧时钟 LRCLK |
| `L/R` | `GND` | 固定为左声道单声道 |

> 固件采样参数对齐：`16000 Hz`、`16-bit Signed Little-Endian`（从 INMP441 的 32-bit 帧右移 14 位取高 16 位）、单声道；每积满 2 秒（`64000 字节`）直接向 `/api/audio/sessions/:id/chunks` 发起 `application/octet-stream` POST。

---

## 3. Hub 音频实时同步协议（已实装于 `hub/src/server.ts`）

所有接口均需携带鉴权头：`Authorization: Bearer <token>`（或 `x-jws-token: <token>`）。

| 接口 | 方法 | 请求体 / 关键请求头 | 行为与幂等说明 |
| --- | --- | --- | --- |
| `/api/audio/sessions` | `POST` | JSON: `{ device, clientSessionId, source, mode, codec, sampleRate, channels, title }` | 按 `(device, clientSessionId)` 幂等创建：首次返回 `201`，重复返回 `200` 与同一 `session.id` |
| `/api/audio/sessions` | `GET` | `?limit=50` | 按时间倒序列出最近录音会话 |
| `/api/audio/sessions/:id` | `GET` | — | 查询会话详情、`ackSeq`、分片列表、转写正文与入库 `itemId` |
| `/api/audio/sessions/:id/chunks` | `POST` | **模式 1（嵌入式首选）**：`Content-Type: application/octet-stream`，请求头 `x-jws-seq`、`x-jws-sha256`（可选）、`x-jws-duration-ms`（可选），Body 为原始字节<br>**模式 2（通用）**：`Content-Type: application/json`，`{ seq, dataBase64, sha256?, durationMs?, partialTranscript? }` | **先原子落盘再确认**：同 `seq` 同哈希重传返回 `200 duplicate: true`；同 `seq` 内容不一致返回 `409`；超 4 MiB 单片或 200 MiB 总长返回 `413` |
| `/api/audio/sessions/:id/finish` | `POST` | 可选 JSON: `{ totalChunks?, transcript?, segments?, engine?, endedAt? }` | 校验 `0..totalChunks-1` 完整性；若缺片返回 `409` 及 `missingSeqs: [...]` 通知客户端补传；完整则拼接生成 `full.wav` / `full.<codec>` |
| `/api/audio/sessions/:id/transcript` | `POST` | JSON: `{ text, segments?, engine? }` | 接收外部 ASR 转写结果，幂等写入 `Store`（`kind: "voice"`），提取待办日程；若命中 `天璇` 唤醒词或 `mode === "voice-command"` 则直路由 `handleUnifiedCommand` |
| `/api/audio/sessions/:id/file` | `GET` | — | 下载已合成的完整音频文件（如 `audio/wav`） |

---

## 4. 本地 ASR 转写与「天璇」联动

1. **后端可插拔钩子**：`createHub(cfg, { transcriber })` 已预留 `AudioTranscriber` 接口；若不注入进程内 `transcriber`，会话结束后状态保持 `transcribing`，可由本机 Python Worker（`Sherpa-ONNX SenseVoice` 或 `faster-whisper`）轮询 `/api/audio/sessions` 下载 `GET .../file` 转写后推回 `POST .../transcript`。
2. **「天璇」自动唤醒与归档联动**：
   - 转写一旦落盘，立即触发 `Store` 归档（`kind: "voice"`）与 `AssistantService` 承诺/日程抽取；
   - 若录音文本以 **「天璇」** 开头（如 *“天璇，提醒我明天上午10点半给张总回电话”*），或会话 `mode` 为 `"voice-command"`，服务端自动剥离唤醒词并转交 `handleUnifiedCommand` 执行召回、建日程或派发多 Agent 任务。

---

## 5. 零硬件本机自检（现在就能跑）

先启动电脑端 Hub（或指定临时测试环境）：
```powershell
# 启动 Hub（首次运行会自动生成 hub/config.json 与 token）
.\Start-Hub.ps1
```

在另一个终端运行跨平台同步客户端自检（生成 3 秒 440Hz PCM16 测试音频，按 2 秒分片走本地 Spool → 二进制上传 → 确认删片 → 合成 WAV → 下载校验）：
```powershell
node scripts/audio-bridge/audio-sync-client.mjs --self-test --hub http://127.0.0.1:7788
```
