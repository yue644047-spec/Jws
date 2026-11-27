import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { discoverHarnesses, runHarness } from './harnesses.mjs';

const root = process.env.WORKBENCH_DSH_ROOT;
if (!root) throw new Error('个人工作台没有指定 DSH 内核目录');
const { defineTool } = await import(pathToFileURL(join(root, 'packages/core/tools/lib/index.js')).href);
export const name = 'personal-workbench-harnesses';
export const inject = ['tools'];

/** Give the DSH root agent explicit, auditable delegation tools. */
export function apply(ctx) {
  const allowed = JSON.parse(process.env.WORKBENCH_ALLOWED_HARNESSES ?? '[]');
  const cwd = process.env.WORKBENCH_TASK_CWD;
  let calls = 0;
  ctx.tools.register(defineTool({
    name: 'workbench_harnesses',
    description: 'List the installed local AI harnesses this workbench task is allowed to delegate to. DeepSeek Harness remains the coordinator.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: () => JSON.stringify(discoverHarnesses().filter(row => allowed.includes(row.id)).map(({ id, name, available, description }) => ({ id, name, available, description }))),
    presentCall: () => ({ card: 'generic', title: '查看本机 Harness' })
  }));
  ctx.tools.register(defineTool({
    name: 'workbench_delegate',
    description: 'Delegate a concrete part of the user task to an installed local harness. Uses the task workspace and that CLI\'s normal approval policy. Maximum four delegations per task. Inspect the returned exit code and output before reporting a result; never repeat an uncertain operation automatically.',
    parameters: {
      harness: { type: 'string', required: true, description: 'An available id returned by workbench_harnesses.' },
      prompt: { type: 'string', required: true, description: 'The complete scoped task, expected deliverable and validation.' }
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      if (!allowed.includes(args.harness)) throw new Error('本次交办未开放这个 Harness');
      if (++calls > 4) throw new Error('本次交办已用完四次委派额度');
      return JSON.stringify(await runHarness(args.harness, args.prompt, cwd, { signal: exec.signal }));
    },
    presentCall: args => ({ card: 'generic', title: '委派给 ' + args.harness, rawInput: args.prompt })
  }));
}
