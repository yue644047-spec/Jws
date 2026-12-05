import type { Config } from './config.ts';
import type { AiResult, Item } from './store.ts';

const CATEGORIES = ['链接', '待办', '想法', '通知', '凭证', '图片', '其他'];

const SYSTEM = `你是信息整理助手，把用户从手机、电脑随手收集来的零散信息整理成结构化条目。
只输出一个 JSON 对象，不要输出解释、不要用 Markdown 代码块包裹。
字段要求：
{"category": 字符串, "title": 字符串, "summary": 字符串, "tags": 字符串数组, "actions": 字符串数组}
category 只能取这些值之一：链接、待办、想法、通知、凭证、图片、其他。
title 不超过 20 个汉字，直白概括内容。
summary 一到两句话，说清这条信息在讲什么。
tags 2 到 4 个，用于以后检索，写具体名词，不要写"信息""内容"这类空词。
actions 是可执行的下一步行动，每条以动词开头；没有就返回空数组。`;

function withTimeout(ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

async function ollamaChat(cfg: Config, model: string, userContent: string, timeoutMs = 90_000, cancellation?: AbortSignal): Promise<string> {
  const { signal, done } = withTimeout(timeoutMs);
  try {
    const res = await fetch(`${cfg.ollamaUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: cancellation ? AbortSignal.any([signal, cancellation]) : signal,
      body: JSON.stringify({
        model,
        stream: false,
        format: 'json',
        options: { temperature: 0.2, num_predict: 400 },
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: userContent },
        ],
      }),
    });
    if (!res.ok) throw new Error(`ollama ${res.status}`);
    const data = (await res.json()) as { message?: { content?: string } };
    return data.message?.content ?? '';
  } finally {
    done();
  }
}

function parseAi(raw: string): AiResult {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < 0) throw new Error('模型没有返回 JSON');
  const obj = JSON.parse(raw.slice(start, end + 1)) as Partial<AiResult>;
  const category = CATEGORIES.includes(obj.category ?? '') ? obj.category! : '其他';
  return {
    category,
    title: (obj.title ?? '').slice(0, 40),
    summary: (obj.summary ?? '').slice(0, 200),
    tags: (obj.tags ?? []).filter((t) => typeof t === 'string').slice(0, 4),
    actions: (obj.actions ?? []).filter((t) => typeof t === 'string').slice(0, 5),
  };
}

/** 模型不可用时的退路：按规则判断，保证不乱丢东西。 */
export function fallbackAi(item: Item): AiResult {
  if (item.signals?.verificationCode) return {
    category: '凭证', title: '验证码', summary: '已自动识别验证码并标记敏感内容。', tags: ['验证码', '敏感'], actions: []
  };
  if (item.signals?.pickupCode) return {
    category: '凭证', title: '快递取件', summary: '取件码：' + item.signals.pickupCode,
    tags: ['快递', '取件码'], actions: ['使用取件码领取包裹']
  };
  const text = item.text.trim();
  const isUrl = /^https?:\/\/\S+$/i.test(text.split(/\s+/)[0] ?? '');
  const looksLikeTask = /(?:^|\n)\s*(?:todo|待办|记得|提醒我|要买|需要)/i.test(text);
  const category = item.kind === 'image' ? '图片' : item.kind === 'notification' ? '通知' : isUrl ? '链接' : looksLikeTask ? '待办' : '其他';
  const firstLine = text.split(/\n/).find((l) => l.trim()) ?? item.title;
  return {
    category,
    title: (item.title || firstLine).slice(0, 20),
    summary: firstLine.slice(0, 80),
    tags: item.app ? [item.app, category] : [category],
    actions: [],
  };
}

export async function classify(cfg: Config, item: Item, signal?: AbortSignal): Promise<AiResult> {
  const parts = [`类型：${item.kind}`];
  if (item.source) parts.push(`来源端：${item.source}`);
  if (item.app) parts.push(`来源应用：${item.app}`);
  if (item.url) parts.push(`链接：${item.url}`);
  parts.push(`内容：\n${item.text.slice(0, 4000)}`);
  const raw = await ollamaChat(cfg, cfg.textModel, parts.join('\n'), 90_000, signal);
  const ai = parseAi(raw);
  if (!ai.title) ai.title = fallbackAi(item).title;
  return ai;
}

export async function describeImage(cfg: Config, base64: string, hint: string, cancellation?: AbortSignal): Promise<string> {
  const { signal, done } = withTimeout(120_000);
  try {
    const res = await fetch(`${cfg.ollamaUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: cancellation ? AbortSignal.any([signal, cancellation]) : signal,
      body: JSON.stringify({
        model: cfg.visionModel,
        stream: false,
        messages: [
          {
            role: 'user',
            content: `用两三句中文说明这张截图里有什么、用户在做什么。${hint ? `补充线索：${hint}` : ''}\n只输出描述本身。`,
            images: [base64],
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`ollama ${res.status}`);
    const data = (await res.json()) as { message?: { content?: string } };
    return (data.message?.content ?? '').trim();
  } finally {
    done();
  }
}

export async function pingOllama(cfg: Config): Promise<{ ok: boolean; models: string[] }> {
  try {
    const res = await fetch(`${cfg.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(4000) });
    const data = (await res.json()) as { models?: { name: string }[] };
    return { ok: true, models: (data.models ?? []).map((m) => m.name) };
  } catch {
    return { ok: false, models: [] };
  }
}
