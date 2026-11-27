# -*- coding: utf-8 -*-
"""Hand-positioned Jarvis architecture; SVG + standalone HTML + 2x PNG.

No graph layout engine or browser is used. PNGs are rendered from text outlines
with the local Microsoft YaHei fonts, so Chinese remains visible in exports.
"""
from __future__ import annotations

import hashlib
import html
from pathlib import Path
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent
W = 1800
C = {
    'bg': '#f4f7fc', 'panel': '#ffffff', 'card': '#ffffff',
    'line': '#d3deef', 'text': '#172b4d', 'muted': '#5e6d84',
    'accent': '#2d56be', 'accent_dim': '#edf3ff', 'amber': '#956014',
    'danger': '#b64f50', 'plan': '#476da8',
}
FONT = 'Microsoft YaHei,Segoe UI,sans-serif'
STATUS = {
    'ready': ('已有', C['accent'], C['accent_dim']),
    'partial': ('部分', C['amber'], '#fff3d9'),
    'new': ('新增', C['plan'], '#edf3ff'),
    'verify': ('待验证', C['amber'], '#fff3d9'),
    'option': ('候选', C['muted'], '#edf0f5'),
}


class Canvas:
    def __init__(self, height, title, description):
        self.height = height
        uid = hashlib.sha256(title.encode()).hexdigest()[:8]
        self.parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{height}" viewBox="0 0 {W} {height}" role="img" aria-labelledby="title-{uid} desc-{uid}">',
                      f'<title id="title-{uid}">{html.escape(title)}</title><desc id="desc-{uid}">{html.escape(description)}</desc>']
        self.rect(0, 0, W, height, C['bg'])
        self.text(56, 49, 'JARVIS  /  PERSONAL SECOND BRAIN', 15, C['accent'], bold=True, spacing=2)
        self.text(56, 118, title, 52, bold=True)
        self.text(56, 162, description, 20, C['muted'])
        self.text(1744, 49, '目标架构 v2.3  ·  2026.11.21', 15, C['muted'], anchor='end')

    def rect(self, x, y, w, h, fill=None, stroke=None, radius=0, dash=False):
        a = f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{radius}" fill="{fill or C["card"]}"'
        if stroke:
            a += f' stroke="{stroke}" stroke-width="1.5"'
        if dash:
            a += ' stroke-dasharray="6 5"'
        self.parts.append(a + '/>')

    def text(self, x, y, value, size=18, color=None, bold=False, anchor='start', spacing=0):
        self.parts.append(f'<text x="{x}" y="{y}" font-family="{FONT}" font-size="{size}" font-weight="{700 if bold else 400}" text-anchor="{anchor}" letter-spacing="{spacing}" fill="{color or C["text"]}">{html.escape(str(value))}</text>')

    def line(self, x1, y1, x2, y2, color=None, width=1.5, dash=False):
        self.parts.append(f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{color or C["line"]}" stroke-width="{width}"' + (' stroke-dasharray="6 5"' if dash else '') + '/>')

    def arrow(self, x1, y1, x2, y2, color=None, dash=False):
        color = color or C['accent']
        self.line(x1, y1, x2, y2, color, 1.8, dash)
        if x2 == x1:
            sign = 1 if y2 > y1 else -1
            points = f'{x2},{y2} {x2-5},{y2-9*sign} {x2+5},{y2-9*sign}'
        else:
            sign = 1 if x2 > x1 else -1
            points = f'{x2},{y2} {x2-9*sign},{y2-5} {x2-9*sign},{y2+5}'
        self.parts.append(f'<polygon points="{points}" fill="{color}"/>')

    def pill(self, x, y, value, kind='new', width=None):
        _, color, bg = STATUS[kind]
        width = width or max(56, len(value) * 14 + 22)
        self.rect(x, y, width, 28, bg, radius=5)
        self.text(x+width/2, y+19, value, 14, color, True, 'middle')

    def node(self, x, y, width, title, sub, status='new', height=102, title_size=21):
        self.rect(x, y, width, height, C['card'], C['line'], 8)
        self.rect(x, y+12, 3, height-24, STATUS[status][1], radius=1)
        self.text(x+19, y+34, title, title_size, bold=True)
        label = STATUS[status][0]
        self.pill(x+width-(len(label)*14+38), y+14, label, status)
        self.text(x+19, y+72, sub, 15, C['muted'])

    def footer(self, y, caption):
        self.line(56, y, 1744, y)
        self.pill(56, y+24, '已有', 'ready')
        self.text(124, y+44, '代码能力已具备', 15, C['muted'])
        self.pill(320, y+24, '部分', 'partial')
        self.text(388, y+44, '已有基础，仍需补齐或真机验证', 15, C['muted'])
        self.pill(720, y+24, '新增', 'new')
        self.text(788, y+44, '本次目标设计，尚未部署', 15, C['muted'])
        self.pill(1088, y+24, '待验证', 'verify', 80)
        self.text(1180, y+44, '受设备或平台能力限制', 15, C['muted'])
        self.pill(1448, y+24, '候选', 'option')
        self.text(1516, y+44, '待选择的专题方向', 15, C['muted'])
        self.text(56, y+85, caption, 15, C['muted'])
        self.text(1744, y+85, 'Jws 0.3 基线  /  个人优先，后续可扩展', 14, C['muted'], anchor='end')

    def svg(self):
        return ''.join(self.parts) + '</svg>'


def architecture():
    from presentation_views import overview
    return overview(Canvas, C, STATUS)


def scenarios():
    from functional_views import flows
    return flows(Canvas, C, STATUS)


def push():
    c = Canvas(1500, '登录后，怎样自动推送到手机', '目标是一次登录绑定、持续自动连接；系统首次通知授权仍由你决定，账号、设备和提醒状态各自有记录。')
    c.pill(56, 194, '目标方案 · 尚未实现', 'new', 202)
    c.text(56, 264, '首次设置 · 无需手机手填 IP 或密钥', 28, bold=True)
    setup = [
        ('1  登录我的账号', '客户端取得受限会话凭证'),
        ('2  自动登记设备', '绑定中枢、设备标识与推送地址'),
        ('3  允许系统通知', '采集权限与通知权限分别申请'),
        ('4  自动恢复订阅', '工作事项 / 三币趋势 / 项目进展'),
    ]
    for i, (name, sub) in enumerate(setup):
        x = [56, 484, 912, 1340][i]
        c.node(x, 294, 404, name, sub, height=110)
        if i < 3:
            c.arrow(x+408, 350, x+424, 350)
    c.text(56, 447, '换机、退出登录与设备丢失：撤销旧绑定，更新推送地址；加密资料还需密钥恢复或受信设备授权。', 19, C['muted'])

    c.text(56, 526, '每次事件 · 从电脑判断，到手机处理', 28, bold=True)
    runtime = [
        ('1  中枢产生事件', '临近事项 / 重要趋势条件变化'),
        ('2  可靠事件发件箱', '唯一事件号 / 版本 / 过期时间'),
        ('3  云端路由与推送', '按账号、订阅和有效设备投递'),
        ('4  手机接收与处理', '点开拉取详情、确认、延后或完成'),
    ]
    for i, (name, sub) in enumerate(runtime):
        x = [56, 484, 912, 1340][i]
        c.node(x, 556, 404, name, sub, height=110)
        if i < 3:
            c.arrow(x+408, 612, x+424, 612)

    c.rect(56, 704, 1688, 140, C['panel'], C['line'], 8)
    c.text(80, 744, '适配系统级推送', 23, C['accent'], True)
    c.text(360, 742, '安卓：OPPO 等厂商通道；有 GMS 的设备可选 FCM', 21)
    c.text(360, 783, '鸿蒙：Push Kit；前台连接用于即时同步，后台通知走系统通道', 21)
    c.text(80, 820, '通知展示受联网、授权、勿扰和系统策略影响；“服务商接受”不等于“用户已读”。', 17, C['muted'])

    c.text(56, 916, '状态分清楚，才知道事情有没有真正办完', 28, bold=True)
    states = [(56, '已入队'), (344, '已提交推送'), (632, '用户打开'), (920, '已读/确认'), (1208, '完成/延后'), (1496, '回写中枢')]
    for i, (x, value) in enumerate(states):
        c.rect(x, 946, 248, 60, '#e4edff' if i == 5 else C['card'], C['line'], 7)
        c.text(x+124, 984, value, 21, C['accent'] if i == 5 else C['text'], i == 5, 'middle')
        if i < 5:
            c.arrow(x+252, 976, x+284, 976)
    c.text(56, 1049, '能回传的状态以 SDK 与 App 实际支持为准；已读/确认由用户交互产生，完成由事项状态产生。', 18, C['muted'])

    details = [
        (56, '原始资料留电脑', ['通话音频与转写、微信工作记录', '项目文件、记忆、模型与分析证据']),
        (640, '云端做轻服务', ['认证与路由、加密队列、已登记提醒', '通知默认通用提示，工作正文不裸推']),
        (1224, '手机处理结果', ['鉴权后读取需要的加密详情', '本地缓存、提醒操作与增量回执']),
    ]
    for x, name, lines in details:
        c.rect(x, 1098, 520, 150, C['card'], C['line'], 8)
        c.text(x+24, 1138, name, 24, bold=True)
        for i, line in enumerate(lines):
            c.text(x+24, 1180+i*32, line, 19, C['muted'])
    c.text(56, 1310, '离线策略', 20, C['accent'], True)
    c.text(202, 1310, '手机离线保留待同步；电脑离线仍可推已登记提醒，但新的本地分析要等电脑恢复。', 20)
    c.text(56, 1352, '全天候币圈采集如要不依赖电脑，需将该采集与分析服务另部署到常开设备；本轮部署选择仍以电脑为主。', 18, C['muted'])
    c.line(56, 1400, 1744, 1400)
    c.text(56, 1442, '参考：Android 通知权限 / Firebase FCM / OPPO PUSH / HarmonyOS Push Kit；官方链接见 HTML 的依据说明。', 16, C['muted'])
    return c.svg()


def work_records():
    c = Canvas(1580, '手机工作与电脑项目 · 两路汇入记忆', '既记录什么时候开始、什么时候推进，也记录有效投入；原始依据、转写推断和你的修正分别保存。')
    c.pill(56, 194, '新增设计 · 录音触发待验证', 'verify', 240)
    c.rect(56, 246, 800, 696, C['panel'], C['line'], 10)
    c.rect(944, 246, 800, 696, C['panel'], C['line'], 10)
    c.text(80, 291, '工作助理 · 微信与通话', 28, bold=True)
    c.text(968, 291, '项目管理 · D:\\app', 28, bold=True)
    c.text(80, 330, '微信走可见通知与授权来源；通话目标如下：', 18, C['muted'])
    c.text(968, 330, '项目事件与工作会话并行记录，再按项目关联：', 18, C['muted'])
    left = [
        ('通话开始 → 触发录音', 'OPPO 当前需手动；自动启动需系统支持', 'verify'),
        ('录音文件 → 可靠传输', '授权访问 / 加密 / 音频分块 / 断点续传', 'new'),
        ('电脑本地转文字', '本地 ASR / 时间戳 / 原音频可回查', 'new'),
        ('识别工作内容与承诺', '区分事实与推断；不清楚的先待确认', 'new'),
        ('进入联系人、项目与日程', '提取责任人 / 截止 / 附件与下一步', 'new'),
    ]
    right = [
        ('发现项目，记录起始证据', '首次发现 / 最早 Git / 手动补记 / 可信度', 'new'),
        ('观察实际推进事件', '文件与 Git 变更 / 构建结果 / 可接入的 Codex', 'new'),
        ('开始或恢复工作会话', '当前项目 / 任务 / 会话起止 / 恢复日志', 'new'),
        ('空闲暂停，切换项目分段', '前台活动辅助判断；支持手动修正与补记', 'new'),
        ('汇总进展与有效时长', '已做 / 阻塞 / 下一步 / 工时与证据来源', 'new'),
    ]
    for x, values in [(80, left), (968, right)]:
        for i, (name, sub, status) in enumerate(values):
            y = 354+i*112
            c.node(x, y, 752, name, sub, status, height=92, title_size=22)
            if i < 4:
                c.arrow(x+376, y+94, x+376, y+110, C['muted'])
    c.arrow(456, 946, 456, 984)
    c.arrow(1344, 946, 1344, 984)
    c.rect(56, 990, 1688, 146, '#eaf1ff', radius=9)
    c.text(80, 1032, '统一工作记录与事项账', 28, C['accent'], True)
    c.text(80, 1074, '人 / 项目 / 事项 / 原文与音频引用 / 发生时间 / 记录时间 / 推断置信 / 修订历史', 22)
    c.text(80, 1110, '可以追问：“这个坑什么时候开的？上次推进到哪？我实际花了多久？接下来最该做什么？”', 19, C['muted'])
    for x in (316, 900, 1484):
        c.arrow(x, 1140, x, 1174)
    outputs = [
        (56, '安排与跟进', '按截止与依赖排期，歧义先确认'),
        (640, '手机提醒', '临近推送，点开查看证据与操作'),
        (1224, '复盘与修正', '完成留痕，纠正归属与工时判断'),
    ]
    for x, name, sub in outputs:
        c.node(x, 1182, 520, name, sub, 'new', height=110, title_size=24)
    c.text(56, 1350, '录音现实边界', 19, C['amber'], True)
    c.text(250, 1350, '用户已确认 OPPO 目前手动点击录音；尚不能据此认定支持通话开始自动录音或自动取到文件。', 18, C['muted'])
    c.text(56, 1392, '时间统计口径', 19, C['accent'], True)
    c.text(250, 1392, '项目存在多久、有哪些推进、实际投入多久分别统计；活跃时长是辅助估计，可按你的补记修正。', 18, C['muted'])
    c.text(56, 1434, '采集控制', 19, C['accent'], True)
    c.text(250, 1434, '会话状态可见、可暂停；采集范围、音频保留期和备份可配置；原音频与转写仍留本机。', 18, C['muted'])
    c.line(56, 1486, 1744, 1486)
    c.text(56, 1530, '两路汇入同一记忆和调度系统；此图是目标处理链路，录音、ASR、项目观察、工时和日历均待实现。', 17, C['muted'])
    return c.svg()


def outlined(svg):
    """Turn text into paths for the raster export, without changing editable SVG."""
    from fontTools.ttLib import TTFont
    from fontTools.pens.svgPathPen import SVGPathPen
    ns = 'http://www.w3.org/2000/svg'
    ET.register_namespace('', ns)
    fonts = {False: TTFont('C:/Windows/Fonts/msyh.ttc', fontNumber=0), True: TTFont('C:/Windows/Fonts/msyhbd.ttc', fontNumber=0)}
    data = {}
    for bold, font in fonts.items():
        data[bold] = (font.getBestCmap(), font.getGlyphSet(), font['hmtx'].metrics, font['head'].unitsPerEm)
    root = ET.fromstring(svg)
    defs = ET.Element(f'{{{ns}}}defs')
    root.insert(0, defs)
    cached = {}
    for parent in list(root.iter()):
        for el in list(parent):
            if el.tag != f'{{{ns}}}text':
                continue
            value = ''.join(el.itertext())
            bold = el.get('font-weight') == '700'
            cmap, glyphs, metrics, units = data[bold]
            size = float(el.get('font-size', '18'))
            spacing = float(el.get('letter-spacing', '0'))
            scale = size / units
            glyph_names = [cmap.get(ord(char), '.notdef') for char in value]
            width = sum(metrics[name][0]*scale for name in glyph_names) + spacing*max(0, len(value)-1)
            x, y = float(el.get('x', '0')), float(el.get('y', '0'))
            if el.get('text-anchor') == 'middle':
                x -= width/2
            elif el.get('text-anchor') == 'end':
                x -= width
            group = ET.Element(f'{{{ns}}}g', {'fill': el.get('fill', C['text'])})
            for name in glyph_names:
                key = (bold, name)
                if key not in cached:
                    pen = SVGPathPen(glyphs)
                    glyphs[name].draw(pen)
                    path_id = 'glyph-' + str(len(cached))
                    ET.SubElement(defs, f'{{{ns}}}path', {'id': path_id, 'd': pen.getCommands()})
                    cached[key] = path_id
                ET.SubElement(group, f'{{{ns}}}use', {'href': '#'+cached[key], 'transform': f'translate({x},{y}) scale({scale}, {-scale})'})
                x += metrics[name][0]*scale+spacing
            parent.insert(list(parent).index(el), group)
            parent.remove(el)
    return ET.tostring(root, encoding='utf-8')


def build():
    import pymupdf
    from brain_blueprint import CORE, TOPICS, function_flow, collaboration, roadmap
    from presentation_views import agent_map, collaboration_flow
    pages = [
        ('architecture', '完整功能总览', architecture()),
        ('agent-map', 'Agent：每项功能的负责人', agent_map(Canvas, C, STATUS, CORE, TOPICS)),
        ('multiagent-collaboration', '多 Agent 协作流程', collaboration_flow(Canvas, C, STATUS)),
        ('core-context', '中枢：记忆、目标与安排', function_flow(Canvas, C, STATUS, '中枢核心 · 记忆、目标与全局安排',
            '知道你是谁、正在做什么、为什么做和下一步怎么安排；这些功能持续为全部专题提供上下文与约束。', CORE[:3], (1, 2, 3))),
        ('core-action', '中枢：决策、执行与校正', function_flow(Canvas, C, STATUS, '中枢核心 · 决策、行动与复盘校正',
            '有证据地比较选择，按授权执行，并以实际结果校正记忆、计划和策略；失败与中断也必须保留。', CORE[3:], (4, 5, 6))),
        ('scenarios', '专题：币圈、项目与工作', scenarios()),
        ('topic-extended', '扩展：学习、生活与财务', function_flow(Canvas, C, STATUS, '扩展专题 · 学习、生活与财务',
            '以下为补充候选，尚未选择；复用记忆、目标、安排与执行能力，按需要逐项接入。', TOPICS[3:6], (10, 11, 12))),
        ('topic-communication', '候选：关系与创作', function_flow(Canvas, C, STATUS, '候选专题 · 关系沟通与创作输出',
            '以下为可选扩展；多 Agent 协作是整个中枢的共同机制，各专题按需接入。', TOPICS[6:], (13, 14))),
        ('collaboration', '跨功能协作案例', collaboration(Canvas, C, STATUS)),
        ('roadmap', '建设路径与验收', roadmap(Canvas, C, STATUS)),
        ('phone-push', '登录与手机推送链路', push()),
        ('work-records', '通话、项目与工时链路', work_records()),
    ]
    for stem, _, svg in pages:
        (ROOT / (stem + '.svg')).write_text(svg, encoding='utf-8')
        document = pymupdf.open(stream=outlined(svg), filetype='svg')
        page = document[0]
        page.get_pixmap(matrix=pymupdf.Matrix(2, 2), alpha=False).save(str(ROOT / (stem + '.png')))
        document.close()

    # Keep previously shared file links useful after the terminology correction.
    for suffix in ('.svg', '.png'):
        (ROOT/('multiagent-writing'+suffix)).write_bytes((ROOT/('multiagent-collaboration'+suffix)).read_bytes())

    tabs = '<label for="view-select">全部视图</label><select id="view-select" aria-label="选择功能架构视图">' + ''.join(f'<option value="{stem}">{title}</option>' for stem, title, _ in pages) + '</select>'
    bodies = ''.join(f'<section id="{stem}" class="sheet{" active" if i==0 else ""}" aria-label="{title}">{svg}</section>' for i, (stem, title, svg) in enumerate(pages))
    content = (ROOT/'atlas.html').read_text(encoding='utf-8')
    replacements = {
        'ATLAS_CSS': (ROOT/'atlas.css').read_text(encoding='utf-8'),
        'ATLAS_JS': (ROOT/'atlas.js').read_text(encoding='utf-8'),
        'ARCHITECTURE_NOTES': (ROOT/'scope-notes.html').read_text(encoding='utf-8'),
        'VIEW_SELECTOR': tabs,
        'DIAGRAM_SHEETS': bodies,
    }
    for placeholder, value in replacements.items():
        content = content.replace(placeholder, value)
    (ROOT/'index.html').write_text(content, encoding='utf-8')
    print(f'Generated: index.html and {len(pages)} editable SVG / 2x PNG diagrams')


if __name__ == '__main__':
    build()
