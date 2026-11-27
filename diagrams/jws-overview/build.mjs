import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Positions are hand placed; the colors come from desktop/ui/style.css.
const dir = import.meta.dirname, W = 1760, H = 1490;
const c = { bg: '#141918', panel: '#19201e', raised: '#202825', line: '#2b3631', text: '#e5ebe7', muted: '#9aa9a0', soft: '#8fa296', mint: '#b3dfc6', mintBg: '#263c31', amber: '#e5c08a', danger: '#ecaca4' };
const parts = [];
const esc = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const box = (x, y, w, h, fill = c.panel, stroke = c.line, radius = 12) => parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" fill="${fill}" stroke="${stroke}"/>`);
const text = (x, y, value, size = 20, color = c.text, weight = 400, extra = '') => parts.push(`<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}" ${extra}>${esc(value)}</text>`);
const line = (x1, y1, x2, y2, color = c.soft, dash = '') => parts.push(`<path d="M${x1} ${y1} L${x2} ${y2}" fill="none" stroke="${color}" stroke-width="2" ${dash ? 'stroke-dasharray="5 6"' : ''} marker-end="url(#arrow)"/>`);
const section = (y, number, label, right = '') => {
  text(74, y, number, 15, c.mint, 700, 'letter-spacing="2"'); text(122, y, label, 20, c.text, 700);
  if (right) text(1686, y, right, 15, c.soft, 400, 'text-anchor="end"');
};
const card = (x, y, w, h, title, sub, accent = false) => {
  box(x, y, w, h, accent ? c.mintBg : c.raised, accent ? '#496d56' : c.line, 10);
  text(x + 20, y + 36, title, 21, accent ? c.mint : c.text, 700);
  text(x + 20, y + 64, sub, 15, c.muted);
};
const lane = (y, label, note, tone = c.mint) => {
  box(64, y, 1632, 140, '#181f1c', c.line, 14);
  text(87, y + 44, label, 22, tone, 700); text(87, y + 72, note, 15, c.muted);
};
const chain = (y, nodes) => {
  const xs = [310, 584, 858, 1132, 1406], width = 230;
  nodes.forEach((node, index) => card(xs[index], y, width, 84, node[0], node[1], node[2]));
  for (let i = 0; i < xs.length - 1; i++) line(xs[i] + width + 8, y + 42, xs[i + 1] - 10, y + 42);
};

parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="title desc"><title id="title">JWS 个人总控目标架构</title><desc id="desc">JWS 接收任务与需求文档，分为简单、复杂和重大任务；复杂任务由 Antigravity 拆解、DeepSeek 编码、Codex 验收，重大任务由 Antigravity 和 Codex 双验收。</desc><defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M1 1 L9 5 L1 9" fill="none" stroke="${c.soft}" stroke-width="1.5"/></marker></defs><g font-family="Segoe UI, Microsoft YaHei, sans-serif">`);
parts.push(`<rect width="${W}" height="${H}" fill="${c.bg}"/>`);
text(72, 65, 'JWS · 个人总控架构', 38, c.text, 700);
text(74, 98, '一处接单 · 按任务复杂度分流 · 以文档交接并验收', 18, c.muted);
box(1500, 42, 186, 38, c.mintBg, '#496d56', 19); text(1593, 67, '目标架构', 16, c.mint, 700, 'text-anchor="middle"');

section(155, '01', '输入与上下文', '同一入口接收你的需求');
card(74, 177, 474, 88, 'JWS 工作台', '文字交办 · 项目选择 · 执行跟踪', true);
card(642, 177, 474, 88, '需求文档', 'Markdown · TXT · Word · PDF');
card(1210, 177, 474, 88, '手机与既有资料', '采集记录 · 项目上下文 · 提醒');

section(320, '02', 'JWS 统筹与任务分级', '判定后选择下方对应路径');
box(74, 342, 1610, 84, c.mintBg, '#496d56', 12);
text(96, 378, '接收并理解', 21, c.mint, 700); text(96, 404, '目标 · 约束 · 验收条件', 15, c.muted);
line(455, 383, 510, 383); text(535, 378, '拆解与分级', 21, c.mint, 700); text(535, 404, '简单 / 复杂 / 重大', 15, c.muted);
line(895, 383, 950, 383); text(975, 378, '选择执行链路', 21, c.mint, 700); text(975, 404, '状态、权限与结果可追踪', 15, c.muted);
text(1655, 393, '↓', 27, c.mint, 700, 'text-anchor="end"');

section(467, '03', '按任务走不同链路', '遇到问题 → 文档反馈 → 原会话返工');
lane(489, '简单任务', '例如定提醒');
chain(517, [['DeepSeek', '理解并直接处理', true], ['JWS 工具', '提醒 · 日程 · 查询'], ['执行结果', '实际状态与回执'], ['任务记录', '回到工作台'], ['通知你', '桌面 / 手机']]);

lane(649, '复杂任务', '项目开发');
chain(677, [['Antigravity', '拆解需求 · 派工', true], ['DeepSeek', '工作台中编程'], ['Codex', '独立审查与测试'], ['验收闸门', '通过 / 退回修复'], ['GitHub', '提交并推送']]);
parts.push(`<path d="M973 769 C973 787 697 787 697 769" fill="none" stroke="${c.amber}" stroke-width="1.5" stroke-dasharray="5 6" marker-end="url(#arrow)"/>`);
box(732, 770, 206, 23, '#181f1c', 'none', 4);
text(835, 785, '不通过：反馈文档返工', 13, c.amber, 400, 'text-anchor="middle"');

lane(809, '重大任务', '更高影响 / 风险', c.amber);
chain(837, [['Antigravity', '拆解需求 · 派工', true], ['DeepSeek', '工作台中编程'], ['双重验收', 'Codex + Antigravity'], ['共同闸门', '两份报告均通过'], ['GitHub', '提交并推送']]);
parts.push(`<path d="M973 929 C973 947 697 947 697 929" fill="none" stroke="${c.amber}" stroke-width="1.5" stroke-dasharray="5 6" marker-end="url(#arrow)"/>`);
box(714, 930, 242, 23, '#181f1c', 'none', 4);
text(835, 945, '任一不通过：反馈文档返工', 13, c.amber, 400, 'text-anchor="middle"');

section(996, '04', '模型之间通过文档交接', '原始需求和每轮结果可回看');
card(74, 1018, 360, 84, '需求文档', '用户目标、约束与验收标准', true);
card(490, 1018, 360, 84, '派工文档', 'Antigravity 拆解任务');
card(906, 1018, 360, 84, '执行与反馈文档', 'DeepSeek 结果 · 返工意见');
card(1322, 1018, 360, 84, '验收报告', 'Codex / Antigravity 独立结论');
line(436, 1060, 480, 1060); line(852, 1060, 896, 1060); line(1268, 1060, 1312, 1060);

section(1170, '05', 'JWS 现有工作区与共同底座', '各链路复用项目与任务上下文');
const domains = [['项目', '目录 · 代码'], ['资料', '文档 · 记录'], ['事项跟进', '任务 · 日程'], ['币圈研究', '信息 · 预警'], ['手机提醒', '消息 · 回执']];
domains.forEach((item, i) => card(74 + i * 326, 1192, 306, 80, item[0], item[1]));
box(74, 1300, 1610, 112, '#1a2420', '#40564a', 12);
text(96, 1337, '共同约束', 18, c.mint, 700);
text(96, 1366, '任务状态可追踪  ·  保留已有改动  ·  验收绑定同一代码快照  ·  只向已有上游推送', 17, c.text);
text(96, 1392, '图中为目标架构；自动分级、分角色执行与双验收仍需实现和真实环境验证。', 15, c.amber);
text(74, 1459, 'JWS  /  ARCHITECTURE  /  本地图，可放大查看', 13, c.soft, 400, 'letter-spacing="1"');
parts.push('</g></svg>');

const svg = parts.join('\n');
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>JWS 个人总控架构</title><style>html,body{margin:0;background:${c.bg};color:${c.text}}svg{display:block;width:100%;height:auto}main{max-width:${W}px;margin:auto}@media print{main{max-width:none}}</style></head><body><main>${svg}</main></body></html>`;
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'architecture.svg'), svg);
writeFileSync(join(dir, 'architecture.html'), html);
const requireHere = createRequire(import.meta.url);
const playwright = requireHere('D:/app/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright');
const browser = await playwright.chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 2 });
  await page.goto(pathToFileURL(join(dir, 'architecture.html')).href, { waitUntil: 'load' });
  await page.screenshot({ path: join(dir, 'architecture.png'), fullPage: true });
} finally { await browser.close(); }
console.log('已生成 JWS 架构图（HTML、SVG、2x PNG）');
