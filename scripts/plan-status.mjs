import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const PLAN_PATH = join(ROOT_DIR, 'docs', 'PLAN.md');
const PKG_PATH = join(ROOT_DIR, 'package.json');

const SUMMARY_START = '<!-- PLAN-SUMMARY:START -->';
const SUMMARY_END = '<!-- PLAN-SUMMARY:END -->';

const TASK_LINE_RE = /^- \[([ x~!])\] `([A-Za-z0-9_-]+)`(?:\s*\(w:(\d+)\))?\s+(.+)$/u;
const EVIDENCE_PATH_RE = /`((?:workbench|hub|desktop|scripts|docs|agent\.md|package\.json)[A-Za-z0-9_./-]*)`/gu;

function makeBar(ratio, width = 14) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function formatPct(ratio) {
  return `${(ratio * 100).toFixed(1)}%`;
}

function getRepoMeta() {
  let version = 'unknown';
  try {
    const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
    if (typeof pkg.version === 'string') version = pkg.version;
  } catch {
    // ignore
  }

  let branch = 'unknown';
  let dirtyCount = 0;
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    }).trim();
    const statusOut = execFileSync('git', ['status', '--short'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
    }).trim();
    dirtyCount = statusOut ? statusOut.split(/\r?\n/u).length : 0;
  } catch {
    // ignore if git unavailable
  }

  return { version, branch, dirtyCount };
}

function parsePlan(markdown) {
  const lines = markdown.split(/\r?\n/u);
  const sections = [];
  let current = null;

  for (const line of lines) {
    const headingMatch = /^##\s+(.+)$/u.exec(line);
    if (headingMatch) {
      const title = headingMatch[1].trim();
      if (current && current.tasks.length > 0) {
        sections.push(current);
      }
      current = {
        title,
        includeInV1: !title.includes('不计入 V1.0'),
        tasks: [],
      };
      continue;
    }

    if (!current) continue;
    const taskMatch = TASK_LINE_RE.exec(line);
    if (!taskMatch) continue;

    const [, rawMark, id, rawWeight, rest] = taskMatch;
    const status =
      rawMark === 'x'
        ? 'done'
        : rawMark === '~'
          ? 'partial'
          : rawMark === '!'
            ? 'blocked'
            : 'todo';
    const weight = rawWeight ? Number(rawWeight) : 1;
    const score = status === 'done' ? 1 : status === 'partial' ? 0.5 : 0;

    const evidencePaths = [];
    const missingPaths = [];
    for (const match of rest.matchAll(EVIDENCE_PATH_RE)) {
      const relPath = match[1];
      evidencePaths.push(relPath);
      const absPath = join(ROOT_DIR, relPath);
      if (!existsSync(absPath)) {
        missingPaths.push(relPath);
      }
    }

    current.tasks.push({
      id,
      status,
      weight,
      score,
      text: rest.trim(),
      evidencePaths,
      missingPaths,
    });
  }

  if (current && current.tasks.length > 0) {
    sections.push(current);
  }

  return sections;
}

function summarizeTasks(tasks) {
  let done = 0;
  let partial = 0;
  let todo = 0;
  let blocked = 0;
  let totalWeight = 0;
  let earnedWeight = 0;

  for (const task of tasks) {
    if (task.status === 'done') done += 1;
    else if (task.status === 'partial') partial += 1;
    else if (task.status === 'blocked') blocked += 1;
    else todo += 1;

    totalWeight += task.weight;
    earnedWeight += task.weight * task.score;
  }

  const ratio = totalWeight > 0 ? earnedWeight / totalWeight : 0;
  return {
    total: tasks.length,
    done,
    partial,
    todo,
    blocked,
    totalWeight,
    earnedWeight,
    ratio,
  };
}

function buildSummaryMarkdown(report) {
  const { meta, overall, sections, missingEvidence } = report;
  const rows = sections.map(sec => {
    const s = sec.stats;
    const tag = sec.includeInV1 ? '' : ' *(远期)*';
    const counts = `${s.done}/${s.total}` + (s.partial ? ` (+${s.partial}部分)` : '') + (s.blocked ? ` (!${s.blocked}阻塞)` : '');
    return `| ${sec.title}${tag} | ${counts} | ${s.earnedWeight.toFixed(1)} / ${s.totalWeight} | \`${makeBar(s.ratio, 10)}\` **${formatPct(s.ratio)}** |`;
  });

  const today = new Date().toISOString().slice(0, 10);
  const lines = [
    `## 总体架构量化总览（更新于 ${today}）`,
    '',
    `- **V1.0 总进度**：\`${makeBar(overall.ratio, 20)}\` **${formatPct(overall.ratio)}**（加权 ${overall.earnedWeight.toFixed(1)} / ${overall.totalWeight}；任务数：完成 ${overall.done} / 部分 ${overall.partial} / 待办 ${overall.todo} / 阻塞 ${overall.blocked}，共 ${overall.total} 项）`,
    `- **仓库快照**：版本 \`v${meta.version}\` ｜ 分支 \`${meta.branch}\` ｜ 未提交变更文件 \`${meta.dirtyCount}\` 个`,
    '',
    '| 阶段 / 验收模块 | 任务完成数 | 加权进度 | 完成率 |',
    '| --- | --- | --- | --- |',
    ...rows,
  ];

  if (missingEvidence.length > 0) {
    lines.push('', `> [!WARNING] 检测到 ${missingEvidence.length} 处证据路径不存在：` + missingEvidence.map(m => `\`${m.id}:${m.path}\``).join('、'));
  }

  return lines.join('\n');
}

function main() {
  const args = new Set(process.argv.slice(2));
  const shouldSync = args.has('--sync');
  const asJson = args.has('--json');

  if (!existsSync(PLAN_PATH)) {
    console.error(`未找到计划文件: ${PLAN_PATH}`);
    process.exit(1);
  }

  const raw = readFileSync(PLAN_PATH, 'utf8');
  const parsedSections = parsePlan(raw);
  const meta = getRepoMeta();

  const sections = parsedSections.map(sec => ({
    title: sec.title,
    includeInV1: sec.includeInV1,
    stats: summarizeTasks(sec.tasks),
    tasks: sec.tasks,
  }));

  const v1Tasks = sections.filter(s => s.includeInV1).flatMap(s => s.tasks);
  const overall = summarizeTasks(v1Tasks);
  const missingEvidence = v1Tasks.flatMap(t => t.missingPaths.map(p => ({ id: t.id, path: p })));
  const pendingTasks = v1Tasks.filter(t => t.status !== 'done');

  const report = { meta, overall, sections, pendingTasks, missingEvidence };

  if (shouldSync) {
    const startIdx = raw.indexOf(SUMMARY_START);
    const endIdx = raw.indexOf(SUMMARY_END);
    if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
      console.error('docs/PLAN.md 缺少 PLAN-SUMMARY 占位标记，无法自动同步。');
      process.exit(1);
    }
    const block = `${SUMMARY_START}\n${buildSummaryMarkdown(report)}\n${SUMMARY_END}`;
    const updated = raw.slice(0, startIdx) + block + raw.slice(endIdx + SUMMARY_END.length);
    writeFileSync(PLAN_PATH, updated, 'utf8');
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log('============================================================');
  console.log(`Jws 总体架构量化进度  (v${meta.version} @ ${meta.branch}, 未提交改动: ${meta.dirtyCount})`);
  console.log('============================================================');
  console.log(
    `V1.0 总进度: [${makeBar(overall.ratio, 20)}] ${formatPct(overall.ratio)}  ` +
      `(完成 ${overall.done} | 部分 ${overall.partial} | 待办 ${overall.todo} | 阻塞 ${overall.blocked} / 共 ${overall.total} 项)`,
  );
  console.log('------------------------------------------------------------');
  for (const sec of sections) {
    const s = sec.stats;
    const scopeTag = sec.includeInV1 ? '' : ' [远期]';
    console.log(
      `${makeBar(s.ratio, 10)} ${formatPct(s.ratio).padStart(6)}  ${sec.title}${scopeTag} ` +
        `(${s.done}/${s.total}${s.partial ? `, +${s.partial}部分` : ''})`,
    );
  }
  console.log('------------------------------------------------------------');
  console.log(`未闭环 V1.0 任务（共 ${pendingTasks.length} 项，按阶段顺序显示前 6 项）：`);
  for (const task of pendingTasks.slice(0, 6)) {
    const badge = task.status === 'partial' ? '[部分]' : task.status === 'blocked' ? '[阻塞]' : '[待办]';
    const shortText = task.text.split('—')[0].trim();
    console.log(`  ${badge} ${task.id} (w:${task.weight}) ${shortText}`);
  }
  if (missingEvidence.length > 0) {
    console.log('------------------------------------------------------------');
    console.log(`警告：发现 ${missingEvidence.length} 处证据路径不存在：`);
    for (const item of missingEvidence) {
      console.log(`  - ${item.id}: ${item.path}`);
    }
  }
  if (shouldSync) {
    console.log('------------------------------------------------------------');
    console.log('已同步最新量化总览到 docs/PLAN.md');
  }
}

main();
