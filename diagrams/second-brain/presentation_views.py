# -*- coding: utf-8 -*-
"""Compact, manually positioned presentation diagrams for the architecture atlas.

The light blue palette follows the user's supplied reference. Full capability
definitions remain in brain_blueprint.py and the detailed views.
"""
from __future__ import annotations

INK = '#172b4d'
BLUE = '#2d56be'
NAVY = '#203f87'
PALE = '#edf3ff'
LINE = '#d3deef'
MUTED = '#5e6d84'
PAPER = '#f4f7fc'
WHITE = '#ffffff'


def box(c, x, y, w, h, title, sub, *, muted=False, tint=False, title_size=25):
    c.rect(x, y, w, h, '#f8fafd' if muted else PALE if tint else WHITE,
           LINE, 10, dash=muted)
    c.text(x+22, y+36, title, title_size, MUTED if muted else INK, True)
    c.text(x+22, y+70, sub, 18, MUTED)


def link(c, x1, y1, x2, y2):
    c.arrow(x1, y1, x2, y2, '#8da7d9')


def group_label(c, x, y, number, title, note='', end=1736):
    c.rect(x, y-25, 36, 34, BLUE, radius=7)
    c.text(x+18, y-1, number, 18, WHITE, True, 'middle')
    c.text(x+52, y+1, title, 27, INK, True)
    if note:
        c.text(end, y, note, 18, MUTED, anchor='end')


def foot(c, y, right='功能设计 · Agent 运行时尚未部署'):
    c.line(64, y, 1736, y, LINE)
    c.text(64, y+34, '个人优先  /  电脑为主  /  按需运行  /  对外动作确认', 18, MUTED)
    c.text(1736, y+34, right, 17, MUTED, anchor='end')


def overview(Canvas, C, STATUS):
    c = Canvas(1200, 'JARVIS · 我的第二大脑',
               '围绕你的目标，连接信息、记忆与行动。每项功能一个负责 Agent，由统筹 Agent 按需协作。')
    box(c, 64, 228, 300, 114, '你 · 手机与电脑', '对话 / 文件 / 通知 / 通话', title_size=25)
    link(c, 374, 284, 420, 284)
    c.rect(432, 216, 936, 148, NAVY, radius=14)
    c.text(466, 261, 'JARVIS / 统筹 Agent', 34, WHITE, True)
    c.text(466, 306, '理解目标', 22, '#e1eaff', True)
    c.text(676, 306, '分派任务', 22, '#e1eaff', True)
    c.text(886, 306, '跟踪进展', 22, '#e1eaff', True)
    c.text(1096, 306, '汇总结果', 22, '#e1eaff', True)
    c.text(466, 340, '有上下文、有负责人、有结果回写', 18, '#c7d8ff')
    link(c, 1380, 284, 1424, 284)
    box(c, 1436, 228, 300, 114, '手机随时接收', '提醒 / 草稿 / 审核 / 确认', title_size=25)

    for x, name, sub in [
        (64, '记忆 Agent', '经历 · 事实 · 资料'),
        (346, '目标 Agent', '方向 · 阶段 · 计划'),
        (628, '安排 Agent', '时间 · 冲突 · 注意力'),
        (910, '决策 Agent', '证据 · 选项 · 推演'),
        (1192, '执行 Agent', '工具 · 行动 · 跟进'),
        (1474, '复盘 Agent', '检验 · 纠错 · 改进'),
    ]:
        box(c, x, 408, 262, 94, name, sub, tint=True, title_size=23)
    link(c, 900, 372, 900, 398)
    link(c, 900, 512, 900, 552)
    c.text(926, 539, '按需协作，状态回写', 17, MUTED)

    group_label(c, 64, 590, '01', '专题 Agent', '每项功能一名负责人 · 跨功能共享上下文并协作')
    for x, number, name, sub in [
        (64, '01', '币圈 Agent', 'BTC · ZEC · ETH / 宏观与趋势预警'),
        (632, '02', '项目 Agent', '开坑记录 / 推进时间线 / 实际工时'),
        (1200, '03', '工作 Agent', '微信与通话 / 承诺 / 日程与跟进'),
    ]:
        box(c, x, 620, 536, 116, name, sub, title_size=27)
        c.text(x+514, 655, number, 17, '#92a8ca', True, 'end')
    for x, name, sub in [
        (64, '学习 Agent', '研究 · 练习 · 复习'),
        (402, '生活 Agent', '日常 · 周期事务 · 出行'),
        (740, '财务 Agent', '账单 · 收支 · 预算'),
        (1078, '关系 Agent', '联系人 · 往来 · 沟通准备'),
        (1416, '创作 Agent', '文稿 · 报告 · 可编辑产物'),
    ]:
        box(c, x, 760, 320, 94, name, sub, muted=True, title_size=23)
        c.text(x+298, 795, '候选', 16, '#73829a', anchor='end')

    group_label(c, 64, 912, '02', '共同底座', '同一份事实依据，同一套任务状态')
    for x, title, sub in [
        (64, '统一记忆与来源', '原文引用 / 关联检索 / 纠错与遗忘'),
        (632, '任务与工具服务', '依赖 / 权限 / 版本 / 真实结果验证'),
        (1200, '账号、同步与推送', '设备绑定 / 加密中转 / 离线回执'),
    ]:
        box(c, x, 942, 536, 104, title, sub, tint=True, title_size=25)
    c.text(64, 1100, '电脑：资料、记忆与主要运算', 21, INK, True)
    c.text(632, 1100, '云端：登录、加密中转与推送', 21, INK, True)
    c.text(1200, 1100, '手机：采集、交互、接收与确认', 21, INK, True)
    foot(c, 1138)
    return c.svg()


def agent_map(Canvas, C, STATUS, core, topics):
    c = Canvas(1240, 'Agent 分工与协作',
               '一个统筹 Agent 管理跨功能任务；每个功能 Agent 对自己的专业结果负责，共用记忆、任务和工具。')
    c.rect(64, 220, 1672, 116, NAVY, radius=14)
    c.text(96, 269, '统筹 Agent', 34, WHITE, True)
    for x, title, sub in [(494, '拆解目标', '明确输入与完成标准'), (900, '选择角色', '安排依赖与并行任务'), (1306, '跟进与汇总', '验证结果，交回给你')]:
        c.text(x, 263, title, 25, WHITE, True)
        c.text(x, 303, sub, 18, '#c7d8ff')
    c.line(900, 344, 900, 372, '#8da7d9')
    c.line(470, 372, 1330, 372, '#8da7d9')
    link(c, 470, 372, 470, 402)
    link(c, 1330, 372, 1330, 402)

    c.rect(64, 410, 812, 490, WHITE, LINE, 13)
    c.rect(924, 410, 812, 490, WHITE, LINE, 13)
    c.text(88, 451, '中枢功能 Agent', 27, BLUE, True)
    c.text(948, 451, '专题功能 Agent', 27, BLUE, True)
    subs = ['个人记忆与资料', '目标、阶段与计划', '全局安排与注意力', '证据、选项与推演', '行动执行与跟进', '复盘与自我校正']
    for i, (item, sub) in enumerate(zip(core, subs)):
        x, y = (88, 482)[i % 2], (480, 612, 744)[i // 2]
        box(c, x, y, 370, 108, item['agent'], sub, tint=True, title_size=24)
    arranged = list(topics)
    subs = ['宏观与三币趋势预警', '项目、进展与工时', '工作记录、承诺与跟进', '学习与研究', '生活事务', '个人财务', '关系与沟通', '创作与输出']
    for i, (item, sub) in enumerate(zip(arranged, subs)):
        x, y = (948, 1342)[i % 2], (480, 578, 676, 774)[i // 2]
        candidate = not item['confirmed']
        box(c, x, y, 370, 82, item['agent'], sub, muted=candidate, title_size=23)
        if candidate:
            c.text(x+348, y+34, '候选', 15, '#73829a', anchor='end')

    c.line(470, 908, 470, 936, '#8da7d9')
    c.line(1330, 908, 1330, 936, '#8da7d9')
    c.line(470, 936, 1330, 936, '#8da7d9')
    link(c, 900, 936, 900, 976)
    group_label(c, 64, 978, '03', '共同服务', '按需运行 · 限定预算 · 可恢复 · 可验证')
    for x, title, sub in [
        (64, '统一记忆', '来源 / 权限 / 修订 / 检索'),
        (490, '任务状态', '输入 / 依赖 / 产物 / 失败'),
        (916, '工具网关', '确认 / 执行 / 回执 / 验证'),
        (1342, '同步与推送', '账号 / 加密 / 离线 / 手机'),
    ]:
        box(c, x, 1010, 394, 104, title, sub, tint=True, title_size=25)
    c.text(64, 1164, '协作方式：带引用接单 → 返回专业结果 → 按归属与版本提交 → 验证后回写；分歧、失败和重要对外动作交给你处理。', 20, MUTED)
    foot(c, 1180)
    return c.svg()


def collaboration_flow(Canvas, C, STATUS):
    c = Canvas(1120, '多 Agent 协作流程',
               '以一条工作承诺为例：明确目标，并行补齐上下文，统筹安排，按授权执行，验证结果并回写。')
    c.rect(64, 220, 1672, 108, NAVY, radius=14)
    c.text(96, 264, '统筹 Agent / 全局协调', 31, WHITE, True)
    c.text(96, 304, '目标、负责人、依赖、权限、预算与完成标准', 19, '#c7d8ff')
    c.text(850, 264, '共同记忆与任务状态', 25, WHITE, True)
    c.text(850, 304, '来源引用 · 当前版本 · 专业产物 · 分歧与失败', 19, '#c7d8ff')
    for x, n, name in [(64, '01', '事件与目标'), (500, '02', '并行补齐背景'), (936, '03', '安排与执行'), (1372, '04', '验证与回写')]:
        group_label(c, x, 385, n, name)

    # All routes use only the gap between adjacent columns; draw behind nodes.
    link(c, 234, 560, 234, 600)
    c.line(404, 672, 458, 672, '#8da7d9')
    c.line(458, 464, 458, 724, '#8da7d9')
    for y in (464, 594, 724):
        link(c, 458, y, 490, y)
        c.line(840, y, 888, y, '#8da7d9')
    c.line(888, 464, 888, 724, '#8da7d9')
    link(c, 888, 476, 926, 476)
    link(c, 1106, 540, 1106, 570)
    c.line(1276, 674, 1322, 674, '#8da7d9')
    c.line(1322, 536, 1322, 674, '#8da7d9')
    link(c, 1322, 536, 1362, 536)
    link(c, 1554, 600, 1554, 670)

    box(c, 64, 420, 340, 132, '工作 Agent', '提取人、事与截止，保留原文', title_size=25)
    box(c, 64, 610, 340, 132, '统筹 Agent', '明确交付标准，建立协作任务', title_size=25)
    for y, name, sub in [(420, '记忆 Agent', '相关沟通、资料与来源'), (550, '项目 Agent', '当前进展、可用材料与缺口'), (680, '目标 Agent', '目标约束与事项优先级')]:
        box(c, 500, y, 340, 88, name, sub, tint=True, title_size=25)
    box(c, 936, 420, 340, 112, '安排 Agent', '检查截止、日程冲突和依赖', title_size=25)
    c.rect(936, 580, 340, 208, WHITE, LINE, 10)
    c.text(958, 615, '执行 Agent', 25, BLUE, True)
    c.text(958, 655, '工具网关', 23, INK, True)
    c.text(958, 684, '准备材料、清单与本地草稿', 18, MUTED)
    c.line(958, 701, 1254, 701, LINE)
    c.text(958, 738, '具体动作确认', 23, INK, True)
    c.text(958, 767, '对外发送前由你确认', 18, MUTED)
    box(c, 1372, 480, 364, 112, '统筹 Agent', '汇总产物与验证结果，交回给你', title_size=25)
    box(c, 1372, 680, 364, 112, '复盘 Agent', '记录结果、偏差与下一步', tint=True, title_size=25)

    c.rect(64, 844, 1672, 76, PALE, radius=10)
    c.text(92, 890, '分歧与失败可追踪', 24, BLUE, True)
    c.text(452, 890, '回到对应负责 Agent 核对；限制轮数与预算，支持暂停、重试与断点恢复。', 20, MUTED)
    c.text(64, 979, '电脑工作台与专业产物', 25, INK, True)
    c.text(632, 979, '来源、任务与状态回写', 25, INK, True)
    c.text(1200, 979, '手机提醒与具体动作确认', 25, INK, True)
    c.text(64, 1018, '各角色按权限读资料，按归属和版本提交；检查工具实际结果后再标记完成，原文与人工修正保留。', 20, MUTED)
    foot(c, 1058, '协作流程设计 · 新增能力尚未实现')
    return c.svg()
