import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { QaTemplate, QaTemplateInput, QaTemplateSnapshot } from '../shared/qa-templates.ts';

export class QaTemplateError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const fail = (message: string, status = 400): never => { throw new QaTemplateError(status, message); };

const MAX_TEMPLATES = 60;
const MAX_TITLE = 40;
const MAX_PROMPT = 4000;
const MAX_TAG = 12;

const clean = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '').trim();

/** 首次启动时写入的问答模板，覆盖工作台最常见的几类提问。 */
const SEED: QaTemplateInput[] = [
  { title: '解释这段代码', prompt: '请逐段解释我接下来贴出的代码：它解决什么问题、关键变量与数据流是什么、有哪些隐含假设和潜在风险。', tag: '理解' },
  { title: '梳理项目结构', prompt: '请扫描当前工作区，梳理核心目录结构、关键模块职责与它们之间的调用关系，并指出最值得先读的三个文件。', tag: '理解' },
  { title: '定位这个报错', prompt: '我遇到一个报错，请帮我定位根因：先复述报错含义，再列出最可能的三个原因，最后给出最小验证步骤。', tag: '排错' },
  { title: '生成产品演示页', prompt: '请设计一个可交互的 HTML 产品演示页面并保存到工作区，我可以在右侧「产品演示」面板直接查看效果。', tag: '产出' },
  { title: '写一份改动说明', prompt: '请把本次改动整理成一份说明文档：改了什么、为什么改、影响范围、如何验证、有哪些遗留风险。', tag: '产出' },
  { title: '评审这段设计', prompt: '请以严格评审者的视角审视这个设计：指出边界条件遗漏、可维护性隐患与过度设计之处，并给出更简单的替代方案。', tag: '评审' },
];

function normalizeInput(raw: unknown): QaTemplateInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('模板必须是对象');
  const body = raw as Record<string, unknown>;
  const title = typeof body.title === 'string' ? clean(body.title) : '';
  const prompt = typeof body.prompt === 'string' ? clean(body.prompt) : '';
  const tag = typeof body.tag === 'string' ? clean(body.tag) : '';
  if (!title) fail('模板标题不能为空');
  if (title.length > MAX_TITLE) fail(`模板标题不能超过 ${String(MAX_TITLE)} 个字`);
  if (!prompt) fail('模板内容不能为空');
  if (prompt.length > MAX_PROMPT) fail(`模板内容不能超过 ${String(MAX_PROMPT)} 个字`);
  if (tag.length > MAX_TAG) fail(`模板标签不能超过 ${String(MAX_TAG)} 个字`);
  return { title, prompt, ...(tag ? { tag } : {}) };
}

/**
 * 工作台内的问答模板：一组可复用的提问句式，选中后填入会话输入框。
 * 数据落在 studioDataDir/qa-templates.json，写入采用临时文件 + 重命名。
 */
export class QaTemplateService {
  private templates: QaTemplate[] = [];
  private readonly file: string;
  private readonly now: () => number;

  constructor(dataDir: string, now: () => number = Date.now) {
    this.file = join(dataDir, 'qa-templates.json');
    this.now = now;
    if (existsSync(this.file)) {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as { templates?: unknown };
      if (!saved || typeof saved !== 'object' || !Array.isArray(saved.templates)) {
        throw new Error('问答模板配置损坏，请保留文件并检查');
      }
      this.templates = saved.templates
        .map(item => {
          try {
            const input = normalizeInput(item);
            const record = item as Record<string, unknown>;
            return {
              ...input,
              id: typeof record.id === 'string' && record.id ? record.id : randomUUID(),
              createdAt: typeof record.createdAt === 'number' ? record.createdAt : this.now(),
              updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : this.now(),
            } satisfies QaTemplate;
          } catch {
            return null;
          }
        })
        .filter((item): item is QaTemplate => item !== null)
        .slice(0, MAX_TEMPLATES);
    } else {
      this.templates = SEED.map(input => ({ ...input, id: randomUUID(), createdAt: this.now(), updatedAt: this.now() }));
      this.save();
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ templates: this.templates }, null, 2), 'utf8');
    renameSync(`${this.file}.tmp`, this.file);
  }

  snapshot(): QaTemplateSnapshot {
    return { templates: this.templates.map(item => ({ ...item })) };
  }

  create(raw: unknown): QaTemplateSnapshot {
    if (this.templates.length >= MAX_TEMPLATES) fail(`最多只能保存 ${String(MAX_TEMPLATES)} 个模板`, 409);
    const input = normalizeInput(raw);
    const at = this.now();
    this.templates.push({ ...input, id: randomUUID(), createdAt: at, updatedAt: at });
    this.save();
    return this.snapshot();
  }

  update(id: string, raw: unknown): QaTemplateSnapshot {
    const target = this.templates.find(item => item.id === id);
    if (!target) throw new QaTemplateError(404, '模板不存在');
    const input = normalizeInput(raw);
    Object.assign(target, input, { updatedAt: this.now() });
    if (!input.tag) delete target.tag;
    this.save();
    return this.snapshot();
  }

  remove(id: string): QaTemplateSnapshot {
    const before = this.templates.length;
    this.templates = this.templates.filter(item => item.id !== id);
    if (this.templates.length === before) fail('模板不存在', 404);
    this.save();
    return this.snapshot();
  }

  /** 恢复出厂模板（保留用户自建模板）。 */
  restoreDefaults(): QaTemplateSnapshot {
    const existing = new Set(this.templates.map(item => item.title));
    for (const input of SEED) {
      if (existing.has(input.title)) continue;
      const at = this.now();
      this.templates.push({ ...input, id: randomUUID(), createdAt: at, updatedAt: at });
    }
    this.templates = this.templates.slice(0, MAX_TEMPLATES);
    this.save();
    return this.snapshot();
  }
}
