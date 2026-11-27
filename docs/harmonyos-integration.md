# 鸿蒙本机采集与主动上报

更新日期：2026-11-18。

2026-11-21 补充：项目同时准备鸿蒙与安卓两套原生采集器，见 [双平台实施与验收](mobile-platforms.md)。下文接收协议两端共用；安卓的 `source` 为 `android`，鸿蒙为 `harmonyos`，平台采集实现与验收分别进行。

本文件描述此次接入实现。旧文档中把鸿蒙采集改为电脑通过 HDC 读屏、要求手机与电脑保持调试连接的内容不属于当前运行方案。

## 采集入口

采用公开 Native 屏幕捕获接口 `OH_AVScreenCapture`，由用户通过系统弹窗授权一个可停止的捕获会话。数据回调在手机侧按间隔提取变化的屏幕画面，正确处理缓冲区格式、行步幅、映射与引用释放，再原子写入 PNG 和待发送描述文件。手机网络代码读取待发送记录并主动请求电脑。

这是屏幕画面采集，不能等同于取得所有后台通知、短信数据库、不可见的聊天内容或受保护页面。

旧版 `AccessibilityExtensionContext.getWindowRootElement`、`getFocusElement`、`AccessibilityElement.attributeValue` 等页面读取接口从 API 12 起已废弃；本实现不调用这些接口。通知订阅扩展接口的存在也不代表个人应用可以获得通用通知监听权限，公开 `SUBSCRIBE_NOTIFICATION` 申请场景有明确限制。

## 接收协议

手机提交 `POST /api/items`，请求头：`Content-Type: application/json` 和 `Authorization: Bearer <token>`。

```json
{
  "device": "手机应用安装后生成的稳定设备标识",
  "clientId": "采集时生成且重试不变的提交标识",
  "kind": "text",
  "source": "harmonyos",
  "text": "采集内容",
  "createdAt": 1794960000000
}
```

图片使用 `kind: image` 和 `image: PNG/JPEG 的 base64`。单图最大 8 MiB，请求最大 20 MiB。未实现多媒体上传；`voice` 仅保留已有文本协议类型，不能据此认为音频文件可直接上传。

成功接收后返回 201（新增）或 200（合并/重复投递）：

```json
{
  "accepted": true,
  "id": "电脑条目标识",
  "clientId": "原提交标识",
  "device": "原设备标识",
  "status": "new",
  "merged": 1,
  "duplicate": false
}
```

确认表示原文、图片及提交凭据已经落盘，不代表 AI 已完成。手机仅在确认中的 `clientId`、`device` 和非空 `id` 均符合当前记录时移除该记录；不因 HTTP 请求结束或网络恢复而直接清空队列。

同一 `device + clientId` 的重投递不重复计数；换用该标识提交不同内容返回 409，手机保留原记录。不同标识的相同内容可按 24 小时规则合并，并累加一次 `merged`。

其他已实现接口：

| 方法 | 地址 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 公开最小健康检查 |
| GET | `/api/stats` | 鉴权后连接验证、统计 |
| GET | `/api/items?limit=&offset=&q=&kind=&status=` | 鉴权查询 |
| GET | `/api/items/:id` | 单条详情 |
| POST | `/api/items/:id/retry` | 重新进行 AI 整理 |
| GET | `/api/raw/:name` | 鉴权读取内容寻址的原图 |
| POST | `/api/items/bulk` | 1–100 条数组；逐条确认，客户端按每条结果处理 |

## 持久化与恢复

手机在应用私有目录中分文件存储队列；Native 先写图片，再发布同标识的 JSON 描述。发送失败采用退避重试，4xx 配置或内容错误暂停相应记录，待用户修正后重试。

电脑使用“临时文件、刷新、改名”提交 Markdown。归档末尾包含带接收凭据的完整恢复记录，`state/items.json` 仅为派生索引。进程重启或索引丢失后扫描归档重建提交凭据，处理丢失响应后的手机重放。编辑归档正文时保留末尾恢复记录；当前恢复会以该记录的原始字段为准，不会解析手工修改的正文来覆盖字段。

电脑 AI 处理和接收确认分开。Ollama 不可用时保留原文、原图及规则回退结果，状态标记为失败，后续可重试。

## 验证边界

当前环境具备 Node.js 24，已执行真实 HTTP 接收和队列核心的故障恢复测试。未检测到 HarmonyOS SDK、Hvigor、OHPM、HDC 或连接的目标设备，尚未生成签名 HAP，也没有真机后台或耗电结论。移动配置静态检查仅用于发现缺失配置、资源和路径。

## 官方依据

- [Native 屏幕捕获数据回调开发流程](https://developer.huawei.com/consumer/en/doc/harmonyos-guides-V14/using-avscreencapture-for-buffer-V14/)
- [API 12 屏幕捕获接口及用户授权状态](https://developer.huawei.com/consumer/en/doc/harmonyos-references-V5/_a_v_screen_capture-V5/)
- [NativeBuffer 格式、映射与行步幅](https://developer.huawei.com/consumer/en/doc/harmonyos-references-V13/_o_h___native_buffer-V13/)
- [zlib 系统库](https://developer.huawei.com/consumer/en/doc/harmonyos-references/zlib/)
- [辅助功能上下文与页面元素接口的废弃标注](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-references/js-apis-inner-application-accessibilityextensioncontext/)
- [受限权限中的 SUBSCRIBE_NOTIFICATION](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/restricted-permissions/)
