import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isAllowedProjectPath, listProjects } from './config.ts';
import type { StudioConfig } from './config.ts';
import { parseInputDocument } from './documents.ts';
import { inspectToolAvailability } from './executables.ts';
import { collectWorkspaceDiff } from './git.ts';
import {
  getLegacyOverview,
  listLegacyNotes,
  listLegacySessions,
  listLegacyTodos,
  readLegacySessionDigest,
} from './legacy.ts';
import { StudioError, DEEPSEEK_MODELS } from './studio.ts';
import { ProjectManagerError } from './project-manager.ts';
import { ProjectCatalogError } from './project-catalog.ts';
import type { StudioService } from './studio.ts';
import { LiveInteractionError, type LiveInteractionService } from './live-interaction.ts';
import { AgentDocsError, type AgentDocsService } from './agent-docs.ts';
import { QaTemplateError, type QaTemplateService } from './qa-templates.ts';
import { AgentPluginError } from './agent-plugins.ts';
import { DshPluginError } from './dsh-plugins.ts';
import { DirectorError } from './director-db.ts';
import type { DirectorService } from './director-engine.ts';
import { VoiceLiveAddonError, type VoiceLiveAddonService } from './voice-live-addon.ts';
import type {
  ApprovalDecisionBy,
  ApprovalPolicy,
  DirectorProjectLifecycle,
  FlowEdge,
  FlowNode,
  FlowPatchRequest,
} from '../shared/director.ts';
import type { LiveWorkspaceMonitor } from './watcher.ts';
import type { AttachedDocument, HmrEvent, ThreadMode } from './types.ts';
import {
  listWorkspaceEntries,
  readWorkspaceFile,
  resolvePreviewFile,
  scanWorkspaceCatalog,
} from './workspace-assets.ts';

function secretEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

const MAX_JSON_BYTES = 4 * 1024 * 1024;
/**
 * 带附件的请求体上限：图片走 base64（膨胀约 1.33 倍），4 MB 原图约 5.4 MB。
 * 上传接口与发送接口（/messages）必须共用同一上限，否则会出现「上传成功、发送 413」。
 */
const MAX_UPLOAD_JSON_BYTES = 8 * 1024 * 1024;

/**
 * 重建前端回传的附件对象。
 * 文本附件只保留 name/content；图片附件必须保留 mime/base64，否则多模态通路会断。
 */
function parseAttachedDocument(input: unknown): AttachedDocument | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as { name?: unknown; content?: unknown; kind?: unknown; mime?: unknown; base64?: unknown; bytes?: unknown };
  if (typeof raw.name !== 'string' || !raw.name.trim()) return undefined;
  const name = raw.name.trim().slice(0, 200);
  if (raw.kind === 'image') {
    if (typeof raw.base64 !== 'string' || !raw.base64) return undefined;
    if (typeof raw.mime !== 'string' || !/^image\/(?:png|jpeg|webp|gif)$/u.test(raw.mime)) return undefined;
    const bytes = typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) && raw.bytes > 0 ? Math.floor(raw.bytes) : undefined;
    return { name, content: '', characters: 0, kind: 'image', mime: raw.mime, base64: raw.base64, ...(bytes ? { bytes } : {}) };
  }
  if (typeof raw.content !== 'string' || !raw.content.trim()) return undefined;
  const content = raw.content.trim();
  return { name, content, characters: content.length, kind: 'text' };
}

/** 解析 diff 接口的分页/逐文件查询参数。 */
function parseDiffQuery(url: URL): { offset?: number; limit?: number; path?: string } {
  const query: { offset?: number; limit?: number; path?: string } = {};
  const rawOffset = url.searchParams.get('offset');
  if (rawOffset !== null && rawOffset.trim() !== '') {
    const offset = Number(rawOffset);
    if (Number.isFinite(offset) && offset >= 0) query.offset = Math.floor(offset);
  }
  const rawLimit = url.searchParams.get('limit');
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const limit = Number(rawLimit);
    if (Number.isFinite(limit) && limit > 0) query.limit = Math.floor(limit);
  }
  const path = url.searchParams.get('path');
  if (path) query.path = path;
  return query;
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  const ctype = req.headers['content-type'] ?? '';
  if (!/^application\/json(?:\s*;|$)/iu.test(ctype)) {
    throw new StudioError(415, '请发送 application/json 请求');
  }
  const len = Number(req.headers['content-length']);
  if (Number.isFinite(len) && len > maxBytes) {
    throw new StudioError(413, '请求体超过大小限制');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) throw new StudioError(413, '请求体超过大小限制');
    chunks.push(buf);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new StudioError(400, 'JSON 格式无效');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StudioError(400, '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

export interface HubDelegate {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  token: string;
  adminToken: string | null;
}

export interface StudioRouterOptions {
  config: StudioConfig;
  studio: StudioService;
  monitor: LiveWorkspaceMonitor;
  hub?: HubDelegate | null;
  devMode: boolean;
  previewToken?: string;
  live?: LiveInteractionService;
  agentDocs?: AgentDocsService;
  qaTemplates?: QaTemplateService;
  director?: DirectorService;
  voiceLive?: VoiceLiveAddonService;
}

export function createStudioApiHandler(options: StudioRouterOptions) {
  const { config, studio, monitor, hub, devMode, previewToken, live, agentDocs, qaTemplates, director, voiceLive } = options;
  const docSearchRoots = [
    config.jwsRoot,
    join(config.jwsRoot, 'desktop'),
    join(config.jwsRoot, 'workbench', 'frontend'),
  ];

  const assertAllowedCwd = (rawCwd: string | null | undefined, fallback = config.jwsRoot): string => {
    const cwd = resolve(rawCwd ?? fallback);
    if (!isAllowedProjectPath(cwd, config.projectsRoot, config.jwsRoot) || !existsSync(cwd)) {
      throw new StudioError(400, '无效的项目目录');
    }
    return cwd;
  };

  return async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      json(res, 400, { error: 'URL 无效' });
      return true;
    }

    const pathname = decodeURIComponent(url.pathname);

    if (pathname.startsWith('/api/hub/')) {
      if (!hub) {
        json(res, 503, { error: 'Hub 数据服务尚未挂载' });
        return true;
      }
      const origUrl = req.url;
      const origHeaders = req.headers;
      const targetPath = '/api/' + pathname.slice('/api/hub/'.length) + url.search;
      req.url = targetPath;
      req.headers = {
        ...origHeaders,
        authorization: `Bearer ${hub.token}`,
        // 复用独立 Hub 时没有本机 admin token，此时不能发送空请求头。
        ...(hub.adminToken ? { 'x-jws-desktop-admin': hub.adminToken } : {}),
      };
      try {
        await hub.handle(req, res);
      } finally {
        req.url = origUrl;
        req.headers = origHeaders;
      }
      return true;
    }

    if (pathname.startsWith('/preview/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const m = /^\/preview\/([^/]+)\/([A-Za-z0-9_-]+)\/(.+)$/u.exec(pathname);
      if (!m?.[1] || !m[2] || !m[3]) {
        json(res, 404, { error: '预览路径无效' });
        return true;
      }
      if (previewToken && !secretEqual(m[1], previewToken)) {
        json(res, 401, { error: '预览凭证无效' });
        return true;
      }
      let decodedCwd = '';
      try {
        decodedCwd = resolve(Buffer.from(m[2], 'base64url').toString('utf8'));
      } catch {
        json(res, 400, { error: '项目路径编码无效' });
        return true;
      }
      if (!isAllowedProjectPath(decodedCwd, config.projectsRoot, config.jwsRoot) || !existsSync(decodedCwd)) {
        json(res, 403, { error: '禁止预览该目录' });
        return true;
      }
      try {
        const { absPath, mimeType } = resolvePreviewFile(decodedCwd, m[3]);
        const size = statSync(absPath).size;
        res.writeHead(200, {
          'content-type': mimeType,
          'content-length': size,
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
          'x-content-type-options': 'nosniff',
        });
        if (req.method === 'HEAD') res.end();
        else createReadStream(absPath).on('error', () => res.destroy()).pipe(res);
      } catch (err) {
        json(res, 404, { error: err instanceof Error ? err.message : '预览文件不存在' });
      }
      return true;
    }

    if (!pathname.startsWith('/api/studio/') && pathname !== '/api/events') {
      return false;
    }

    try {
      if (pathname.startsWith('/api/studio/live/')) {
        if (!live) throw new LiveInteractionError(503, '直播互动后台尚未加载，请重启工作台');
        if (req.method === 'GET' && pathname === '/api/studio/live/state') {
          live.heartbeat(); json(res, 200, live.snapshot()); return true;
        }
        if (req.method === 'GET' && pathname === '/api/studio/live/audience') {
          json(res, 200, live.audience()); return true;
        }
        if (req.method === 'POST' && pathname === '/api/studio/live/pulse') {
          const body = await readJsonBody(req, 1024);
          live.heartbeat(body.speaking === true); json(res, 200, live.snapshot()); return true;
        }
        if (req.method === 'POST' && pathname === '/api/studio/live/probe') {
          json(res, 200, await live.probeOcr()); return true;
        }
        if (req.method === 'PATCH' && pathname === '/api/studio/live/settings') {
          json(res, 200, live.configure(await readJsonBody(req))); return true;
        }
        if (req.method === 'POST' && pathname === '/api/studio/live/messages') {
          const body = await readJsonBody(req, 8192);
          json(res, 200, live.ingest(body, body.source === 'bridge' ? 'bridge' : 'manual')); return true;
        }
        if (req.method === 'POST' && pathname === '/api/studio/live/frame') {
          const body = await readJsonBody(req);
          json(res, 200, await live.recognize(body.base64)); return true;
        }
        const action = /^\/api\/studio\/live\/messages\/([^/]+)\/(answer|publish|dismiss|adopt)$/u.exec(pathname);
        if (req.method === 'POST' && action) {
          const body = await readJsonBody(req, 8192);
          const result = action[2] === 'answer' ? await live.generate(action[1])
            : action[2] === 'publish' ? live.publish(action[1], body.answer)
            : action[2] === 'adopt' ? live.adopt(action[1]) : live.dismiss(action[1]);
          json(res, 200, result); return true;
        }
        throw new LiveInteractionError(404, '直播互动接口不存在');
      }
      if (pathname.startsWith('/api/studio/agent-docs')) {
        if (!agentDocs) throw new AgentDocsError(503, 'agent.md 规则服务尚未加载，请重启工作台');
        if (req.method === 'GET' && pathname === '/api/studio/agent-docs') {
          json(res, 200, agentDocs.read(assertAllowedCwd(url.searchParams.get('cwd'))));
          return true;
        }
        if (req.method === 'PUT' && pathname === '/api/studio/agent-docs') {
          const body = await readJsonBody(req, 512 * 1024);
          const scope = body.scope === 'workspace' ? 'workspace' : body.scope === 'library' ? 'library' : null;
          if (!scope) throw new AgentDocsError(400, 'scope 只能是 library 或 workspace');
          if (typeof body.content !== 'string') throw new AgentDocsError(400, 'content 必须是文本');
          json(res, 200, agentDocs.save(assertAllowedCwd(url.searchParams.get('cwd')), scope, body.content));
          return true;
        }
        if (req.method === 'DELETE' && pathname === '/api/studio/agent-docs') {
          json(res, 200, agentDocs.remove(assertAllowedCwd(url.searchParams.get('cwd'))));
          return true;
        }
        throw new AgentDocsError(404, 'agent.md 规则接口不存在');
      }
      if (pathname.startsWith('/api/studio/qa-templates')) {
        if (!qaTemplates) throw new QaTemplateError(503, '问答模板服务尚未加载，请重启工作台');
        if (req.method === 'GET' && pathname === '/api/studio/qa-templates') {
          json(res, 200, qaTemplates.snapshot());
          return true;
        }
        if (req.method === 'POST' && pathname === '/api/studio/qa-templates') {
          json(res, 200, qaTemplates.create(await readJsonBody(req, 64 * 1024)));
          return true;
        }
        if (req.method === 'POST' && pathname === '/api/studio/qa-templates/restore') {
          json(res, 200, qaTemplates.restoreDefaults());
          return true;
        }
        const templateMatch = /^\/api\/studio\/qa-templates\/([^/]+)$/u.exec(pathname);
        if (templateMatch?.[1] && req.method === 'PATCH') {
          json(res, 200, qaTemplates.update(templateMatch[1], await readJsonBody(req, 64 * 1024)));
          return true;
        }
        if (templateMatch?.[1] && req.method === 'DELETE') {
          json(res, 200, qaTemplates.remove(templateMatch[1]));
          return true;
        }
        throw new QaTemplateError(404, '问答模板接口不存在');
      }
      if (pathname.startsWith('/api/studio/director')) {
        if (!director) throw new DirectorError(503, '指挥台状态机服务尚未加载，请重启工作台');
        if (req.method === 'GET' && pathname === '/api/studio/director/projects') {
          json(res, 200, director.listProjects());
          return true;
        }
        if (req.method === 'POST' && pathname === '/api/studio/director/projects') {
          const body = await readJsonBody(req);
          json(res, 201, director.createProject({
            name: typeof body.name === 'string' ? body.name : '',
            cwd: typeof body.cwd === 'string' ? body.cwd : '',
            ...(body.approvalPolicy === 'strict' || body.approvalPolicy === 'balanced' || body.approvalPolicy === 'managed'
              ? { approvalPolicy: body.approvalPolicy as ApprovalPolicy }
              : {}),
            ...(typeof body.budgetLimitUsd === 'number' ? { budgetLimitUsd: body.budgetLimitUsd } : {}),
            ...(typeof body.testCommand === 'string' ? { testCommand: body.testCommand } : {}),
            ...(Array.isArray(body.protectedTestPaths) ? { protectedTestPaths: body.protectedTestPaths.map(String) } : {}),
            ...(Array.isArray(body.acceptanceCriteria) ? { acceptanceCriteria: body.acceptanceCriteria.map(String) } : {}),
            ...(typeof body.nodeTitle === 'string' ? { nodeTitle: body.nodeTitle } : {}),
            ...(typeof body.nodeSummary === 'string' ? { nodeSummary: body.nodeSummary } : {}),
          }));
          return true;
        }
        const projectMatch = /^\/api\/studio\/director\/projects\/([^/]+)$/u.exec(pathname);
        if (projectMatch?.[1] && req.method === 'GET') {
          const afterSeqRaw = Number(url.searchParams.get('afterSeq') ?? 0);
          const afterSeq = Number.isFinite(afterSeqRaw) && afterSeqRaw > 0 ? Math.floor(afterSeqRaw) : 0;
          json(res, 200, director.getProjectDetail(projectMatch[1], afterSeq));
          return true;
        }
        const policyMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/policy$/u.exec(pathname);
        if (policyMatch?.[1] && req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const policy = body.approvalPolicy;
          if (policy !== 'strict' && policy !== 'balanced' && policy !== 'managed') {
            throw new DirectorError(400, 'approvalPolicy 只能是 strict、balanced 或 managed');
          }
          json(res, 200, director.updateProjectPolicy(policyMatch[1], policy));
          return true;
        }
        const flowPatchMatch = /^\/api\/studio\/director\/flows\/([^/]+)\/patch$/u.exec(pathname);
        if (flowPatchMatch?.[1] && req.method === 'POST') {
          const body = await readJsonBody(req);
          json(res, 200, director.patchFlow({
            flowId: flowPatchMatch[1],
            baseVersion: Number(body.baseVersion),
            opId: typeof body.opId === 'string' ? body.opId : '',
            actor: body.actor === 'project_lead' ? 'project_lead' : 'user',
            operations: Array.isArray(body.operations) ? (body.operations as FlowPatchRequest['operations']) : [],
          }));
          return true;
        }
        const startRunMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/runs$/u.exec(pathname);
        if (startRunMatch?.[1] && req.method === 'POST') {
          const body = await readJsonBody(req);
          const detail = await director.freezeAndStartRun(startRunMatch[1], {
            prompt: typeof body.prompt === 'string' ? body.prompt : '',
            ...(typeof body.flowId === 'string' ? { flowId: body.flowId } : {}),
            ...(Array.isArray(body.acceptanceCriteria) ? { acceptanceCriteria: body.acceptanceCriteria.map(String) } : {}),
            ...(Array.isArray(body.protectedTestPaths) ? { protectedTestPaths: body.protectedTestPaths.map(String) } : {}),
            ...(typeof body.budgetLimitUsd === 'number' ? { budgetLimitUsd: body.budgetLimitUsd } : {}),
            ...(body.allowDirtyBaseline === true ? { allowDirtyBaseline: true } : {}),
            ...(typeof body.maxRetriesPerNode === 'number' ? { maxRetriesPerNode: body.maxRetriesPerNode } : {}),
            ...(typeof body.modelAdapter === 'string' ? { modelAdapter: body.modelAdapter } : {}),
          });
          json(res, 202, detail);
          return true;
        }
        const stopRunMatch = /^\/api\/studio\/director\/runs\/([^/]+)\/stop$/u.exec(pathname);
        if (stopRunMatch?.[1] && req.method === 'POST') {
          json(res, 200, await director.emergencyStop(stopRunMatch[1]));
          return true;
        }
        const resumeRunMatch = /^\/api\/studio\/director\/runs\/([^/]+)\/resume$/u.exec(pathname);
        if (resumeRunMatch?.[1] && req.method === 'POST') {
          json(res, 202, await director.resumeRun(resumeRunMatch[1]));
          return true;
        }
        const decideGateMatch = /^\/api\/studio\/director\/gates\/([^/]+)\/decide$/u.exec(pathname);
        if (decideGateMatch?.[1] && req.method === 'POST') {
          const body = await readJsonBody(req);
          const decision = body.decision === 'approved' ? 'approved' : body.decision === 'rejected' ? 'rejected' : null;
          if (!decision) throw new DirectorError(400, 'decision 只能是 approved 或 rejected');
          const decidedBy: ApprovalDecisionBy =
            body.decidedBy === 'ai_reviewer' || body.decidedBy === 'policy_auto' ? body.decidedBy : 'user';
          json(res, 200, director.decideGate(decideGateMatch[1], decision, decidedBy));
          return true;
        }
        const requireMethod = (name: keyof DirectorService) => {
          if (typeof director[name] !== 'function') {
            throw new DirectorError(503, '后端服务尚未重启以加载最新能力，请重启工作台');
          }
        };
        if (pathname === '/api/studio/director/projects/onboard-existing' && req.method === 'POST') {
          requireMethod('onboardExistingProject');
          const body = await readJsonBody(req);
          json(
            res,
            201,
            await director.onboardExistingProject({
              ...(typeof body.name === 'string' ? { name: body.name } : {}),
              cwd: typeof body.cwd === 'string' ? body.cwd : '',
              ...(typeof body.goal === 'string' ? { goal: body.goal } : {}),
              ...(body.approvalPolicy === 'strict' || body.approvalPolicy === 'balanced' || body.approvalPolicy === 'managed'
                ? { approvalPolicy: body.approvalPolicy as ApprovalPolicy }
                : {}),
              ...(typeof body.budgetLimitUsd === 'number' ? { budgetLimitUsd: body.budgetLimitUsd } : {}),
            }),
          );
          return true;
        }
        const lifecycleMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/lifecycle$/u.exec(pathname);
        if (lifecycleMatch?.[1] && req.method === 'PATCH') {
          requireMethod('setProjectLifecycle');
          const body = await readJsonBody(req);
          const statusRaw = body.lifecycleStatus;
          if (statusRaw !== 'active' && statusRaw !== 'delivered' && statusRaw !== 'archived') {
            throw new DirectorError(400, 'lifecycleStatus 只能是 active、delivered 或 archived');
          }
          json(
            res,
            200,
            director.setProjectLifecycle(
              lifecycleMatch[1],
              statusRaw as DirectorProjectLifecycle,
              typeof body.note === 'string' ? body.note : undefined,
            ),
          );
          return true;
        }
        const nextIterMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/next-iteration$/u.exec(pathname);
        if (nextIterMatch?.[1] && req.method === 'POST') {
          requireMethod('startNextIteration');
          const body = await readJsonBody(req);
          json(
            res,
            200,
            await director.startNextIteration(
              nextIterMatch[1],
              typeof body.prompt === 'string' ? body.prompt : '',
              body.mode === 'new_flow' ? 'new_flow' : 'split_suite',
            ),
          );
          return true;
        }
        const distillMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/distill$/u.exec(pathname);
        if (distillMatch?.[1] && req.method === 'POST') {
          requireMethod('distillProjectDelivery');
          const body = await readJsonBody(req);
          json(
            res,
            200,
            director.distillProjectDelivery(distillMatch[1], {
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(typeof body.license === 'string' ? { license: body.license } : {}),
              ...(typeof body.enableL3 === 'boolean' ? { enableL3: body.enableL3 } : {}),
            }),
          );
          return true;
        }
        const addMemoryMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/memories$/u.exec(pathname);
        if (addMemoryMatch?.[1] && req.method === 'POST') {
          requireMethod('addProjectMemory');
          const body = await readJsonBody(req);
          const section = String(body.section ?? 'confirmed_requirements');
          const validSections = ['confirmed_requirements', 'key_decisions', 'current_status', 'known_issues', 'conventions'];
          if (!validSections.includes(section)) {
            throw new DirectorError(400, `无效的共享记忆分区: ${section}`);
          }
          json(
            res,
            200,
            director.addProjectMemory(addMemoryMatch[1], {
              section: section as 'confirmed_requirements' | 'key_decisions' | 'current_status' | 'known_issues' | 'conventions',
              title: typeof body.title === 'string' ? body.title : '',
              content: typeof body.content === 'string' ? body.content : '',
              source: body.source === 'main_agent' || body.source === 'system' ? body.source : 'user',
              supersedesId: typeof body.supersedesId === 'string' ? body.supersedesId : null,
            }),
          );
          return true;
        }
        const deactivateMemoryMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/memories\/([^/]+)\/deactivate$/u.exec(pathname);
        if (deactivateMemoryMatch?.[1] && deactivateMemoryMatch?.[2] && req.method === 'POST') {
          requireMethod('deactivateProjectMemory');
          json(res, 200, director.deactivateProjectMemory(deactivateMemoryMatch[1], deactivateMemoryMatch[2]));
          return true;
        }
        const l3GrantMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/l3-grant$/u.exec(pathname);
        if (l3GrantMatch?.[1] && req.method === 'PATCH') {
          requireMethod('setL3MemoryGrant');
          const body = await readJsonBody(req);
          json(
            res,
            200,
            director.setL3MemoryGrant(
              l3GrantMatch[1],
              Boolean(body.granted),
              typeof body.note === 'string' ? body.note : null,
            ),
          );
          return true;
        }
        const rollbackPreviewMatch = /^\/api\/studio\/director\/checkpoints\/([^/]+)\/rollback-preview$/u.exec(pathname);
        if (rollbackPreviewMatch?.[1] && req.method === 'GET') {
          requireMethod('previewRollback');
          json(res, 200, await director.previewRollback(rollbackPreviewMatch[1]));
          return true;
        }
        const rollbackMatch = /^\/api\/studio\/director\/checkpoints\/([^/]+)\/rollback$/u.exec(pathname);
        if (rollbackMatch?.[1] && req.method === 'POST') {
          requireMethod('rollbackCheckpoint');
          json(res, 200, await director.rollbackCheckpoint(rollbackMatch[1]));
          return true;
        }
        const mergeMainMatch = /^\/api\/studio\/director\/runs\/([^/]+)\/merge-main$/u.exec(pathname);
        if (mergeMainMatch?.[1] && req.method === 'POST') {
          requireMethod('mergeAcceptedRunToMain');
          json(res, 200, await director.mergeAcceptedRunToMain(mergeMainMatch[1]));
          return true;
        }
        if (pathname === '/api/studio/director/models' && req.method === 'GET') {
          requireMethod('getModelMatrix');
          json(res, 200, director.getModelMatrix());
          return true;
        }
        if (pathname === '/api/studio/director/backups' && req.method === 'POST') {
          requireMethod('createManualBackup');
          json(res, 201, director.createManualBackup());
          return true;
        }
        const parseFlowKind = (value: unknown):
          | 'execution'
          | 'blueprint'
          | 'research'
          | 'gameplay'
          | 'frontend'
          | 'backend'
          | 'art_audio'
          | 'qa'
          | 'release'
          | undefined => {
          return value === 'execution' ||
            value === 'blueprint' ||
            value === 'research' ||
            value === 'gameplay' ||
            value === 'frontend' ||
            value === 'backend' ||
            value === 'art_audio' ||
            value === 'qa' ||
            value === 'release'
            ? value
            : undefined;
        };
        const generateFlowMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/flows\/generate$/u.exec(pathname);
        if (generateFlowMatch?.[1] && req.method === 'POST') {
          requireMethod('generateFlowFromPrompt');
          const body = await readJsonBody(req);
          json(
            res,
            200,
            await director.generateFlowFromPrompt(generateFlowMatch[1], {
              prompt: typeof body.prompt === 'string' ? body.prompt : '',
              ...(typeof body.flowId === 'string' ? { flowId: body.flowId } : {}),
              mode:
                body.mode === 'new_flow' || body.mode === 'split_suite'
                  ? body.mode
                  : 'replace',
              kind: parseFlowKind(body.kind),
            }),
          );
          return true;
        }
        const createFlowMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/flows$/u.exec(pathname);
        if (createFlowMatch?.[1] && req.method === 'POST') {
          requireMethod('createProjectFlow');
          const body = await readJsonBody(req);
          json(
            res,
            201,
            director.createProjectFlow(createFlowMatch[1], {
              title: typeof body.title === 'string' ? body.title : '',
              kind: parseFlowKind(body.kind),
              ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
              ...(Array.isArray(body.upstreamFlowIds)
                ? { upstreamFlowIds: body.upstreamFlowIds.filter((v): v is string => typeof v === 'string') }
                : {}),
              ...(Array.isArray(body.nodes)
                ? { nodes: body.nodes as Array<Omit<FlowNode, 'status' | 'latestAttemptId' | 'artifactIds' | 'retryCount'>> }
                : {}),
              ...(Array.isArray(body.edges) ? { edges: body.edges as FlowEdge[] } : {}),
            }),
          );
          return true;
        }
        const propagateStaleMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/flows\/([^/]+)\/propagate-stale$/u.exec(pathname);
        if (propagateStaleMatch?.[1] && propagateStaleMatch?.[2] && req.method === 'POST') {
          requireMethod('propagateUpstreamChange');
          const body = await readJsonBody(req);
          const triggerNodeId = typeof body.triggerNodeId === 'string' ? body.triggerNodeId : '';
          if (!triggerNodeId) throw new DirectorError(400, 'triggerNodeId 不能为空');
          json(
            res,
            200,
            director.propagateUpstreamChange(
              propagateStaleMatch[1],
              propagateStaleMatch[2],
              triggerNodeId,
              typeof body.reason === 'string' ? body.reason : undefined,
            ),
          );
          return true;
        }
        if (pathname === '/api/studio/director/agents' && req.method === 'GET') {
          requireMethod('listAgents');
          json(res, 200, director.listAgents());
          return true;
        }
        if (pathname === '/api/studio/director/agents/hire-check' && req.method === 'POST') {
          requireMethod('checkBeforeHiringAgent');
          const body = await readJsonBody(req);
          const category = String(body.category ?? 'design') as 'meta' | 'lead' | 'design' | 'engineering' | 'qa' | 'research' | 'ops';
          json(
            res,
            200,
            director.checkBeforeHiringAgent({
              name: typeof body.name === 'string' ? body.name : '',
              category,
              summary: typeof body.summary === 'string' ? body.summary : '',
              desiredCapabilities: Array.isArray(body.desiredCapabilities) ? body.desiredCapabilities.map(String) : undefined,
            }),
          );
          return true;
        }
        if (pathname === '/api/studio/director/agents' && req.method === 'POST') {
          requireMethod('hireOrUpdateAgent');
          const body = await readJsonBody(req);
          const category = String(body.category ?? 'design') as 'meta' | 'lead' | 'design' | 'engineering' | 'qa' | 'research' | 'ops';
          json(
            res,
            201,
            director.hireOrUpdateAgent({
              id: typeof body.id === 'string' ? body.id : undefined,
              name: typeof body.name === 'string' ? body.name : '',
              category,
              summary: typeof body.summary === 'string' ? body.summary : '',
              systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : '',
              skills: Array.isArray(body.skills) ? body.skills.map(String) : undefined,
              requiredCapabilities: Array.isArray(body.requiredCapabilities) ? body.requiredCapabilities.map(String) : undefined,
              requestedCap: typeof body.requestedCap === 'object' && body.requestedCap !== null ? (body.requestedCap as Record<string, never>) : undefined,
              createdBy: body.createdBy === 'system' || body.createdBy === 'user' ? body.createdBy : 'agent-builder',
            }),
          );
          return true;
        }
        const trialAgentMatch = /^\/api\/studio\/director\/agents\/([^/]+)\/trial$/u.exec(pathname);
        if (trialAgentMatch?.[1] && req.method === 'POST') {
          requireMethod('trialChatAgent');
          const body = await readJsonBody(req);
          const contextValues =
            typeof body.contextValues === 'object' && body.contextValues !== null
              ? (body.contextValues as Record<string, string>)
              : {};
          json(res, 200, director.trialChatAgent(trialAgentMatch[1], typeof body.prompt === 'string' ? body.prompt : '', contextValues));
          return true;
        }
        const upgradeAgentMatch = /^\/api\/studio\/director\/agents\/([^/]+)\/upgrade$/u.exec(pathname);
        if (upgradeAgentMatch?.[1] && req.method === 'POST') {
          requireMethod('upgradeAgentFromFeedback');
          const body = await readJsonBody(req);
          json(res, 200, director.upgradeAgentFromFeedback(upgradeAgentMatch[1], typeof body.feedback === 'string' ? body.feedback : ''));
          return true;
        }
        if (pathname === '/api/studio/director/skills' && req.method === 'GET') {
          requireMethod('listLocalSkills');
          json(res, 200, director.listLocalSkills());
          return true;
        }
        if (pathname === '/api/studio/director/skills/scan-external' && req.method === 'POST') {
          requireMethod('scanExternalSkill');
          const body = await readJsonBody(req);
          json(
            res,
            200,
            director.scanExternalSkill({
              id: typeof body.id === 'string' ? body.id : '',
              name: typeof body.name === 'string' ? body.name : '',
              description: typeof body.description === 'string' ? body.description : undefined,
              sourceUrl: typeof body.sourceUrl === 'string' ? body.sourceUrl : '',
              version: typeof body.version === 'string' ? body.version : '',
              license: typeof body.license === 'string' ? body.license : '',
              content: typeof body.content === 'string' ? body.content : '',
              fileNames: Array.isArray(body.fileNames) ? body.fileNames.map(String) : undefined,
            }),
          );
          return true;
        }
        if (pathname === '/api/studio/director/skills/author' && req.method === 'POST') {
          requireMethod('authorTextSkill');
          const body = await readJsonBody(req);
          json(
            res,
            201,
            director.authorTextSkill({
              slug: typeof body.slug === 'string' ? body.slug : '',
              name: typeof body.name === 'string' ? body.name : '',
              description: typeof body.description === 'string' ? body.description : '',
              instructions: typeof body.instructions === 'string' ? body.instructions : '',
            }),
          );
          return true;
        }
        if (pathname === '/api/studio/director/resources' && req.method === 'GET') {
          requireMethod('listResources');
          json(res, 200, director.listResources());
          return true;
        }
        if (pathname === '/api/studio/director/resources' && req.method === 'POST') {
          requireMethod('saveResourceRevision');
          const body = await readJsonBody(req);
          json(
            res,
            201,
            director.saveResourceRevision({
              assetId: typeof body.assetId === 'string' ? body.assetId : undefined,
              kind:
                body.kind === 'doc' ||
                body.kind === 'template' ||
                body.kind === 'image' ||
                body.kind === 'audio' ||
                body.kind === 'shader' ||
                body.kind === 'prompt'
                  ? body.kind
                  : undefined,
              title: typeof body.title === 'string' ? body.title : undefined,
              author: typeof body.author === 'string' ? body.author : undefined,
              changeNote: typeof body.changeNote === 'string' ? body.changeNote : undefined,
              license: typeof body.license === 'string' ? body.license : undefined,
              content: typeof body.content === 'string' ? body.content : '',
            }),
          );
          return true;
        }
        const diffResourceMatch = /^\/api\/studio\/director\/resources\/([^/]+)\/diff$/u.exec(pathname);
        if (diffResourceMatch?.[1] && req.method === 'GET') {
          requireMethod('diffResourceRevisions');
          const from = url.searchParams.get('from') ?? 'v1';
          const to = url.searchParams.get('to') ?? 'v2';
          json(res, 200, director.diffResourceRevisions(diffResourceMatch[1], from, to));
          return true;
        }
        const rollbackResourceMatch = /^\/api\/studio\/director\/resources\/([^/]+)\/rollback$/u.exec(pathname);
        if (rollbackResourceMatch?.[1] && req.method === 'POST') {
          requireMethod('rollbackResource');
          const body = await readJsonBody(req);
          const targetVersion = typeof body.targetVersion === 'string' ? body.targetVersion : '';
          if (!targetVersion) throw new DirectorError(400, 'targetVersion 不能为空');
          json(res, 200, director.rollbackResource(rollbackResourceMatch[1], targetVersion, typeof body.author === 'string' ? body.author : 'user'));
          return true;
        }
        const claimResourceMatch = /^\/api\/studio\/director\/projects\/([^/]+)\/resources\/claim$/u.exec(pathname);
        if (claimResourceMatch?.[1] && req.method === 'POST') {
          requireMethod('claimResourceToProject');
          const body = await readJsonBody(req);
          const assetId = typeof body.assetId === 'string' ? body.assetId : '';
          if (!assetId) throw new DirectorError(400, 'assetId 不能为空');
          json(
            res,
            201,
            director.claimResourceToProject(
              claimResourceMatch[1],
              assetId,
              typeof body.relativeDir === 'string' ? body.relativeDir : '.jws-resources',
            ),
          );
          return true;
        }
        if (pathname === '/api/studio/director/repos/scan' && req.method === 'GET') {
          requireMethod('scanLocalRepos');
          json(res, 200, await director.scanLocalRepos());
          return true;
        }
        if (pathname === '/api/studio/director/repos/init' && req.method === 'POST') {
          requireMethod('initLocalRepoGit');
          const body = await readJsonBody(req);
          const dirPath = typeof body.dirPath === 'string' ? body.dirPath : '';
          if (!dirPath) throw new DirectorError(400, 'dirPath 不能为空');
          json(res, 200, await director.initLocalRepoGit(dirPath));
          return true;
        }
        throw new DirectorError(404, '指挥台接口不存在');
      }
      if (pathname.startsWith('/api/studio/addon')) {
        if (!voiceLive) throw new VoiceLiveAddonError(503, '天璇语音与实况增强包尚未挂载，请重启工作台');
        if (pathname === '/api/studio/addon/state' && req.method === 'GET') {
          json(res, 200, voiceLive.getSnapshot());
          return true;
        }
        if (pathname === '/api/studio/addon/voice/settings' && req.method === 'PATCH') {
          const body = await readJsonBody(req);
          json(res, 200, voiceLive.updateVoiceSettings(body));
          return true;
        }
        if (pathname === '/api/studio/addon/voice/command' && req.method === 'POST') {
          const body = await readJsonBody(req);
          json(
            res,
            200,
            await voiceLive.handleVoiceCommand({
              text: typeof body.text === 'string' ? body.text : '',
              pushToTalk: Boolean(body.pushToTalk),
            }),
          );
          return true;
        }
        if (pathname === '/api/studio/addon/voice/interrupt' && req.method === 'POST') {
          const body = await readJsonBody(req);
          json(
            res,
            200,
            voiceLive.interruptTts(typeof body.reason === 'string' ? body.reason : 'user_barge_in'),
          );
          return true;
        }
        if (pathname === '/api/studio/addon/voice/project' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const projectId = typeof body.projectId === 'string' ? body.projectId : '';
          if (!projectId) throw new VoiceLiveAddonError(400, 'projectId 不能为空');
          json(res, 200, voiceLive.selectProject(projectId));
          return true;
        }
        if (pathname === '/api/studio/addon/obs/scene' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const scene = typeof body.scene === 'string' ? body.scene : '';
          if (!scene) throw new VoiceLiveAddonError(400, 'scene 不能为空');
          json(res, 200, await voiceLive.switchScene(scene));
          return true;
        }
        if (pathname === '/api/studio/addon/danmaku/ingest' && req.method === 'POST') {
          const body = await readJsonBody(req);
          json(
            res,
            201,
            voiceLive.ingestDanmaku({
              nickname: typeof body.nickname === 'string' ? body.nickname : '观众',
              text: typeof body.text === 'string' ? body.text : '',
            }),
          );
          return true;
        }
        const adoptDanmakuMatch = /^\/api\/studio\/addon\/danmaku\/([^/]+)\/adopt$/u.exec(pathname);
        if (adoptDanmakuMatch?.[1] && req.method === 'POST') {
          const body = await readJsonBody(req);
          json(
            res,
            200,
            await voiceLive.adoptSuggestionDraft(adoptDanmakuMatch[1], {
              ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
              confirmFlagged: Boolean(body.confirmFlagged),
            }),
          );
          return true;
        }
        const dismissDanmakuMatch = /^\/api\/studio\/addon\/danmaku\/([^/]+)\/dismiss$/u.exec(pathname);
        if (dismissDanmakuMatch?.[1] && req.method === 'POST') {
          json(res, 200, voiceLive.dismissSuggestionDraft(dismissDanmakuMatch[1]));
          return true;
        }
        if (pathname === '/api/studio/addon/public-stage' && req.method === 'GET') {
          json(res, 200, voiceLive.getPublicStageSnapshot());
          return true;
        }
        throw new VoiceLiveAddonError(404, '增强包接口不存在');
      }
      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const sendEvent = (event: string, payload: unknown) => {
          if (res.destroyed || res.writableEnded) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        };
        sendEvent('connected', { devMode, at: Date.now(), hmr: monitor.getHmrHistory() });
        const unsub = monitor.subscribe((event, payload) => sendEvent(event, payload));
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
        }, 20_000);
        req.on('close', () => {
          clearInterval(heartbeat);
          unsub();
        });
        return true;
      }

      if (pathname === '/api/studio/bootstrap' && req.method === 'GET') {
        const projects = await listProjects(config.projectsRoot, config.jwsRoot);
        const studioProjects = studio.listStudioProjects();
        const tools = inspectToolAvailability(config);
        const threads = studio.listThreads();
        const activeCwd = threads[0]?.cwd ?? studioProjects[0]?.cwd ?? config.jwsRoot;
        const activeThreadId = threads[0]?.id ?? null;
        monitor.watchWorkspace(activeCwd, activeThreadId
          ? () => studio.getThread(activeThreadId)?.gitBaseline ?? null
          : undefined);
        json(res, 200, {
          jwsRoot: config.jwsRoot,
          projectsRoot: config.projectsRoot,
          devMode,
          previewToken: previewToken ?? '',
          defaultProvider: config.defaultProvider,
          defaultModel: config.defaultModel,
          // 由后端下发可选模型列表，前端不再手写一份常量，避免两边漂移。
          models: DEEPSEEK_MODELS,
          projects,
          studioProjects,
          tools,
          threads,
          traffic: studio.getTrafficSummary(),
          hmr: monitor.getHmrHistory(),
        });
        return true;
      }

      if (pathname === '/api/studio/plugins/market' && req.method === 'GET') {
        json(res, 200, studio.plugins.marketplace());
        return true;
      }
      const marketInstall = /^\/api\/studio\/plugins\/market\/([a-z][a-z\d_]{2,39})\/install$/u.exec(pathname);
      if (marketInstall?.[1] && req.method === 'POST') {
        json(res, 201, studio.plugins.installMarket(marketInstall[1]));
        return true;
      }
      if (pathname === '/api/studio/plugins/import' && req.method === 'POST') {
        json(res, 201, studio.plugins.importPackage(await readJsonBody(req)));
        return true;
      }
      const pluginExport = /^\/api\/studio\/plugins\/([a-z][a-z\d_]{1,39})\/export$/u.exec(pathname);
      if (pluginExport?.[1] && req.method === 'GET') {
        json(res, 200, studio.plugins.exportPackage(pluginExport[1]));
        return true;
      }
      if (pathname === '/api/studio/plugins') {
        if (req.method === 'GET') { json(res, 200, studio.plugins.snapshot()); return true; }
        if (req.method === 'POST') { json(res, 201, studio.plugins.create(await readJsonBody(req))); return true; }
      }
      const pluginMatch = /^\/api\/studio\/plugins\/([a-z][a-z\d_]{1,39})$/u.exec(pathname);
      if (pluginMatch?.[1]) {
        if (req.method === 'PATCH') { json(res, 200, studio.plugins.setEnabled(pluginMatch[1], (await readJsonBody(req)).enabled)); return true; }
        if (req.method === 'DELETE') { json(res, 200, studio.plugins.remove(pluginMatch[1])); return true; }
      }
      if (pathname === '/api/studio/dsh' && req.method === 'GET') {
        json(res, 200, await studio.dsh.snapshot());
        return true;
      }
      if (pathname === '/api/studio/dsh/runtime' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.action === 'start') await studio.dsh.start();
        else if (body.action === 'stop') await studio.dsh.stop();
        else if (body.action === 'restart') await studio.dsh.restart();
        else throw new DshPluginError(400, 'action 需为 start、stop 或 restart');
        json(res, 200, { snapshot: await studio.dsh.snapshot(), message: body.action === 'stop' ? 'DSH 插件运行时已停止' : 'DSH 插件运行时已就绪' });
        return true;
      }
      if (pathname === '/api/studio/dsh/refresh' && req.method === 'POST') {
        await studio.dsh.refreshTools();
        json(res, 200, { snapshot: await studio.dsh.snapshot(), message: '插件工具列表已刷新' });
        return true;
      }
      if (pathname === '/api/studio/dsh/indexes' && req.method === 'PUT') {
        await studio.dsh.setIndexes((await readJsonBody(req)).indexes);
        json(res, 200, { snapshot: await studio.dsh.snapshot(), message: '索引源已更新' });
        return true;
      }
      if (pathname === '/api/studio/dsh/market' && req.method === 'GET') {
        const index = url.searchParams.get('index') ?? '';
        const query = url.searchParams.get('query') ?? '';
        const offset = Number(url.searchParams.get('offset') ?? 0);
        json(res, 200, await studio.dsh.searchMarket(index, query, offset));
        return true;
      }
      if (pathname === '/api/studio/dsh/bundle' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.confirm !== true) throw new DshPluginError(400, '启用或停用 DSH 插件需要在界面中确认风险');
        if (typeof body.enabled !== 'boolean') throw new DshPluginError(400, 'enabled 必须为布尔值');
        const result = await studio.dsh.setBundle(String(body.name ?? ''), body.enabled);
        json(res, 200, { snapshot: await studio.dsh.snapshot(), ...result });
        return true;
      }
      if (pathname === '/api/studio/dsh/install' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.confirm !== true) throw new DshPluginError(400, '安装第三方 DSH 插件需要在界面中确认风险');
        const result = await studio.dsh.installBundle(body.spec);
        json(res, 200, { snapshot: await studio.dsh.snapshot(), ...result });
        return true;
      }
      if (pathname === '/api/studio/dsh/remove' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.confirm !== true) throw new DshPluginError(400, '移除 DSH 插件需要在界面中确认风险');
        const result = await studio.dsh.removeBundle(String(body.name ?? ''));
        json(res, 200, { snapshot: await studio.dsh.snapshot(), ...result });
        return true;
      }
      const answerMatch = /^\/api\/studio\/threads\/([^/]+)\/questions\/([^/]+)\/answer$/u.exec(pathname);
      if (answerMatch?.[1] && answerMatch[2] && req.method === 'POST') {
        json(res, 200, studio.answerQuestion(answerMatch[1], answerMatch[2], await readJsonBody(req)));
        return true;
      }

      if (pathname === '/api/studio/traffic' && req.method === 'GET') {
        json(res, 200, studio.getTrafficSummary());
        return true;
      }

      if (pathname === '/api/studio/traffic/budget' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = studio.updateTrafficBudget({
          dailyTokenLimit: typeof body.dailyTokenLimit === 'number' ? body.dailyTokenLimit : undefined,
          threadTokenLimit: typeof body.threadTokenLimit === 'number' ? body.threadTokenLimit : undefined,
          rpmLimit: typeof body.rpmLimit === 'number' ? body.rpmLimit : undefined,
          warningRatio: typeof body.warningRatio === 'number' ? body.warningRatio : undefined,
          maxRetriesOnRateLimit: typeof body.maxRetriesOnRateLimit === 'number' ? body.maxRetriesOnRateLimit : undefined,
        });
        json(res, 200, { budget: updated, summary: studio.getTrafficSummary() });
        return true;
      }

      if (pathname === '/api/studio/domains' && req.method === 'GET') {
        json(res, 200, { domains: studio.listDomains() });
        return true;
      }

      if (pathname === '/api/studio/domains/route' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text : '';
        if (!text.trim()) throw new StudioError(400, '请提供要路由的任务文本');
        const preferred = typeof body.preferredDomain === 'string' ? body.preferredDomain : undefined;
        json(res, 200, studio.routeCommand(text, preferred));
        return true;
      }

      if (pathname === '/api/studio/tuner/policies' && req.method === 'GET') {
        const domainId = url.searchParams.get('domainId') ?? undefined;
        json(res, 200, {
          policies: studio.listTunerPolicies(domainId),
          metrics: domainId ? studio.getTunerMetrics(domainId) : undefined,
        });
        return true;
      }

      if (pathname === '/api/studio/tuner/rollback' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const domainId = typeof body.domainId === 'string' ? body.domainId : 'code';
        const reason = typeof body.reason === 'string' ? body.reason : undefined;
        const restored = studio.rollbackTunerPolicy(domainId, reason);
        if (!restored) throw new StudioError(400, '没有可回滚的上一版本策略');
        json(res, 200, { restored });
        return true;
      }

      if (pathname === '/api/studio/orchestrate' && req.method === 'GET') {
        json(res, 200, { runs: studio.listOrchestrations() });
        return true;
      }

      if (pathname === '/api/studio/orchestrate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text : '';
        if (!text.trim()) throw new StudioError(400, '请填写协作任务需求');
        const cwd = body.cwd ? assertAllowedCwd(typeof body.cwd === 'string' ? body.cwd : undefined) : undefined;
        const mode = body.mode === 'chat' || body.mode === 'major' || body.mode === 'pipeline' || body.mode === 'autopilot'
          ? (body.mode as ThreadMode)
          : 'pipeline';
        const run = studio.startOrchestration({
          text,
          cwd,
          projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
          mode,
          preferredDomain: typeof body.preferredDomain === 'string' ? body.preferredDomain : undefined,
        });
        json(res, 202, run);
        return true;
      }

      if (pathname === '/api/studio/project-manager' && req.method === 'GET') {
        json(res, 200, studio.projectManager.overview());
        return true;
      }
      if (pathname === '/api/studio/project-manager/catalog/sync' && req.method === 'POST') {
        const body = await readJsonBody(req);
        json(res, 200, studio.syncProjectCatalog(body.names));
        return true;
      }
      const projectTimeMatch = /^\/api\/studio\/project-manager\/projects\/([^/]+)\/time(?:\/(entries|timer\/start))?$/u.exec(pathname);
      if (projectTimeMatch?.[1]) {
        const id = projectTimeMatch[1];
        if (!projectTimeMatch[2] && req.method === 'GET') { json(res, 200, { ...studio.projectTime.overview(id), ...(studio.projectTime.lastError ? { error: studio.projectTime.lastError } : {}) }); return true; }
        if (projectTimeMatch[2] && req.method === 'POST') {
          const body = await readJsonBody(req); json(res, 201, projectTimeMatch[2] === 'entries' ? studio.projectTime.createEntry(id, body) : studio.projectTime.startTimer(id, body)); return true;
        }
      }
      const timeEntryMatch = /^\/api\/studio\/project-manager\/time\/entries\/([^/]+)(?:\/(confirm|void|reopen))?$/u.exec(pathname);
      if (timeEntryMatch?.[1]) {
        if (!timeEntryMatch[2] && req.method === 'PATCH') { json(res, 200, studio.projectTime.patchEntry(timeEntryMatch[1], await readJsonBody(req))); return true; }
        if (timeEntryMatch[2] && req.method === 'POST') { json(res, 200, studio.projectTime.actEntry(timeEntryMatch[1], { ...await readJsonBody(req), action: timeEntryMatch[2] })); return true; }
      }
      const timeTimerMatch = /^\/api\/studio\/project-manager\/time\/timer\/([^/]+)\/(pause|resume|finish|discard)$/u.exec(pathname);
      if (timeTimerMatch?.[1] && req.method === 'POST') { json(res, 200, studio.projectTime.actTimer(timeTimerMatch[1], { ...await readJsonBody(req), action: timeTimerMatch[2] })); return true; }
      const projectMilestoneMatch = /^\/api\/studio\/project-manager\/projects\/([^/]+)\/milestones$/u.exec(pathname);
      if (projectMilestoneMatch?.[1]) {
        if (req.method === 'GET') { json(res, 200, studio.milestones.list(projectMilestoneMatch[1])); return true; }
        if (req.method === 'POST') { json(res, 201, studio.createProjectMilestone(projectMilestoneMatch[1], await readJsonBody(req))); return true; }
      }
      const milestoneMatch = /^\/api\/studio\/project-manager\/milestones\/([^/]+)(?:\/(accept|cancel|reopen))?$/u.exec(pathname);
      if (milestoneMatch?.[1]) {
        const id = milestoneMatch[1]; const action = milestoneMatch[2];
        if (!action && req.method === 'GET') { json(res, 200, studio.milestones.get(id)); return true; }
        if (!action && req.method === 'PATCH') { json(res, 200, studio.updateProjectMilestone(id, await readJsonBody(req))); return true; }
        if (action && req.method === 'POST') {
          const body = await readJsonBody(req);
          json(res, 200, action === 'accept' ? studio.milestones.accept(id, body) : studio.actProjectMilestone(id, { ...body, action })); return true;
        }
      }
      const projectWorkMatch = /^\/api\/studio\/project-manager\/projects\/([^/]+)\/work-items$/u.exec(pathname);
      if (projectWorkMatch?.[1]) {
        if (req.method === 'GET') { json(res, 200, studio.workItems.list(projectWorkMatch[1])); return true; }
        if (req.method === 'POST') { json(res, 201, studio.createProjectWorkItem(projectWorkMatch[1], await readJsonBody(req))); return true; }
      }
      const workPlanMatch = /^\/api\/studio\/project-manager\/runs\/([^/]+)\/tasks\/([^/]+)\/work-plan\/(preview|import)$/u.exec(pathname);
      if (workPlanMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = workPlanMatch[3] === 'preview' ? studio.previewProjectWorkPlan(workPlanMatch[1]!, workPlanMatch[2]!, body.plan) : studio.importProjectWorkPlan(workPlanMatch[1]!, workPlanMatch[2]!, body);
        json(res, 200, result); return true;
      }
      const planWorkMatch = /^\/api\/studio\/project-manager\/runs\/([^/]+)\/tasks\/([^/]+)\/work-item$/u.exec(pathname);
      if (planWorkMatch?.[1] && planWorkMatch[2] && req.method === 'POST') {
        await readJsonBody(req); json(res, 201, studio.createWorkItemFromPlan(planWorkMatch[1], planWorkMatch[2])); return true;
      }
      const workEvidenceMatch = /^\/api\/studio\/project-manager\/work-items\/([^/]+)\/evidence\/([^/]+)\/([^/]+)$/u.exec(pathname);
      if (workEvidenceMatch?.[1] && workEvidenceMatch[2] && workEvidenceMatch[3] && req.method === 'GET') {
        json(res, 200, studio.workItems.readEvidence(workEvidenceMatch[1], workEvidenceMatch[2], workEvidenceMatch[3])); return true;
      }
      const workItemMatch = /^\/api\/studio\/project-manager\/work-items\/([^/]+)(?:\/(prepare|start|stop|submit|accept|rework|cancel|reopen))?$/u.exec(pathname);
      if (workItemMatch?.[1]) {
        const id = workItemMatch[1]; const action = workItemMatch[2];
        if (!action && req.method === 'GET') { json(res, 200, studio.workItems.get(id)); return true; }
        if (!action && req.method === 'PATCH') { json(res, 200, studio.updateProjectWorkItem(id, await readJsonBody(req))); return true; }
        if (action && req.method === 'POST') {
          const body = await readJsonBody(req); let result: unknown;
          if (['prepare', 'start', 'stop'].includes(action) && !Number.isSafeInteger(body.revision)) throw new ProjectManagerError(400, '请提供工作项当前版本');
          if (action === 'prepare') result = studio.prepareWorkItemThread(id, body.revision as number);
          else if (action === 'start') result = studio.startWorkItem(id, body.revision as number);
          else if (action === 'stop') result = studio.stopWorkItem(id, body.revision as number);
          else if (action === 'submit') result = studio.workItems.submit(id, body);
          else if (action === 'accept') result = studio.workItems.accept(id, body);
          else result = studio.actProjectWorkItem(id, { ...body, action });
          json(res, 200, result); return true;
        }
      }
      const profileMatch = /^\/api\/studio\/project-manager\/projects\/([^/]+)$/u.exec(pathname);
      if (profileMatch?.[1] && req.method === 'PATCH') {
        json(res, 200, studio.projectManager.updateProfile(profileMatch[1], await readJsonBody(req)));
        return true;
      }
      const projectRunMatch = /^\/api\/studio\/project-manager\/projects\/([^/]+)\/runs$/u.exec(pathname);
      if (projectRunMatch?.[1] && req.method === 'POST') {
        const body = await readJsonBody(req);
        json(res, 202, studio.projectManager.start(projectRunMatch[1], body.request));
        return true;
      }
      const managerRunMatch = /^\/api\/studio\/project-manager\/runs\/([^/]+)(?:\/(resume|cancel))?$/u.exec(pathname);
      if (managerRunMatch?.[1]) {
        const id = managerRunMatch[1];
        if (req.method === 'GET' && !managerRunMatch[2]) { json(res, 200, studio.projectManager.getRun(id)); return true; }
        if (req.method === 'POST' && managerRunMatch[2]) {
          await readJsonBody(req);
          json(res, 200, managerRunMatch[2] === 'resume' ? studio.projectManager.resume(id) : studio.projectManager.cancel(id));
          return true;
        }
      }

      if (pathname === '/api/studio/projects' && req.method === 'GET') {
        json(res, 200, { projects: studio.listStudioProjects() });
        return true;
      }

      if (pathname === '/api/studio/projects' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const created = studio.createStudioProject({
          name: typeof body.name === 'string' ? body.name : undefined,
          cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
          folderName: typeof body.folderName === 'string' ? body.folderName : undefined,
          createEmptyDir: body.createEmptyDir === true,
          description: typeof body.description === 'string' ? body.description : undefined,
          pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
          previewUrl: typeof body.previewUrl === 'string' || body.previewUrl === null ? (body.previewUrl as string | null) : undefined,
          demoEntry: typeof body.demoEntry === 'string' || body.demoEntry === null ? (body.demoEntry as string | null) : undefined,
        });
        json(res, 201, created);
        return true;
      }

      const projectMatch = /^\/api\/studio\/projects\/([^/]+)$/u.exec(pathname);
      if (projectMatch?.[1]) {
        const id = projectMatch[1];
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = studio.updateStudioProject(id, {
            name: typeof body.name === 'string' ? body.name : undefined,
            description: typeof body.description === 'string' ? body.description : undefined,
            pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
            previewUrl: body.previewUrl === null || typeof body.previewUrl === 'string' ? (body.previewUrl as string | null) : undefined,
            demoEntry: body.demoEntry === null || typeof body.demoEntry === 'string' ? (body.demoEntry as string | null) : undefined,
          });
          json(res, 200, updated);
          return true;
        }
        if (req.method === 'DELETE') {
          studio.deleteStudioProject(id);
          json(res, 200, { ok: true });
          return true;
        }
      }

      if (pathname === '/api/studio/diff' && req.method === 'GET') {
        const cwd = assertAllowedCwd(url.searchParams.get('cwd'));
        // 带上线程基线：否则前端初次加载/切换线程时拿到的 diff 没有 baseline，
        // ownership 会退化成 unknown，无法判断改动是否属于当前线程。
        const threadId = url.searchParams.get('threadId');
        const baselineProvider = threadId
          ? () => studio.getThread(threadId)?.gitBaseline ?? null
          : undefined;
        monitor.watchWorkspace(cwd, baselineProvider);
        const diff = await collectWorkspaceDiff(cwd, undefined, {
          ...parseDiffQuery(url),
          ...(threadId ? { baseline: studio.getThread(threadId)?.gitBaseline ?? null } : {}),
        });
        json(res, 200, diff);
        return true;
      }

      if (pathname === '/api/studio/files' && req.method === 'GET') {
        const cwd = assertAllowedCwd(url.searchParams.get('cwd'));
        const rel = url.searchParams.get('path') ?? '';
        try {
          json(res, 200, listWorkspaceEntries(cwd, rel));
        } catch (err) {
          throw new StudioError(400, err instanceof Error ? err.message : '读取目录失败');
        }
        return true;
      }

      if (pathname === '/api/studio/file' && req.method === 'GET') {
        const cwd = assertAllowedCwd(url.searchParams.get('cwd'));
        const rel = url.searchParams.get('path') ?? '';
        try {
          json(res, 200, readWorkspaceFile(cwd, rel));
        } catch (err) {
          throw new StudioError(400, err instanceof Error ? err.message : '读取文件失败');
        }
        return true;
      }

      if (pathname === '/api/studio/catalog' && req.method === 'GET') {
        const cwd = assertAllowedCwd(url.searchParams.get('cwd'));
        json(res, 200, scanWorkspaceCatalog(cwd));
        return true;
      }

      if (pathname === '/api/studio/documents' && req.method === 'POST') {
        const body = await readJsonBody(req, MAX_UPLOAD_JSON_BYTES);
        const doc = await parseInputDocument(body, docSearchRoots);
        json(res, 200, doc);
        return true;
      }

      if (pathname === '/api/studio/threads' && req.method === 'GET') {
        json(res, 200, { threads: studio.listThreads() });
        return true;
      }

      if (pathname === '/api/studio/threads' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const autoAdvance = typeof body.autoAdvance === 'boolean'
          ? body.autoAdvance
          : body.autoAdvance && typeof body.autoAdvance === 'object'
            ? (body.autoAdvance as { enabled?: boolean; maxAutoRounds?: number; maxStagnantRounds?: number; tokenBudget?: number })
            : undefined;
        const thread = studio.createThread({
          projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
          parentId: typeof body.parentId === 'string' || body.parentId === null ? (body.parentId as string | null) : undefined,
          cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          mode: body.mode === 'chat' || body.mode === 'major' || body.mode === 'pipeline' || body.mode === 'autopilot' ? body.mode : undefined,
          model: typeof body.model === 'string' ? body.model : undefined,
          provider: typeof body.provider === 'string' ? body.provider : undefined,
          autoAdvance,
        });
        json(res, 201, thread);
        return true;
      }

      const threadMatch = /^\/api\/studio\/threads\/([^/]+)(?:\/(messages|rework|resume|cancel|push|diff|summarize))?$/u.exec(pathname);
      if (threadMatch?.[1]) {
        const id = threadMatch[1];
        const action = threadMatch[2];
        if (!action && req.method === 'GET') {
          const thread = studio.getThread(id);
          monitor.watchWorkspace(thread.cwd, () => studio.getThread(id)?.gitBaseline ?? null);
          json(res, 200, thread);
          return true;
        }
        if (!action && req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = studio.updateThreadMeta(id, {
            pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
            title: typeof body.title === 'string' ? body.title : undefined,
            mode: body.mode === 'chat' || body.mode === 'major' || body.mode === 'pipeline' || body.mode === 'autopilot' ? (body.mode as ThreadMode) : undefined,
            model: typeof body.model === 'string' ? body.model : undefined,
            previewUrl: body.previewUrl === null || typeof body.previewUrl === 'string' ? (body.previewUrl as string | null) : undefined,
          });
          json(res, 200, updated);
          return true;
        }
        if (!action && req.method === 'DELETE') {
          studio.deleteThread(id);
          json(res, 200, { ok: true });
          return true;
        }
        if (action === 'diff' && req.method === 'GET') {
          const thread = studio.getThread(id);
          monitor.watchWorkspace(thread.cwd, () => studio.getThread(id)?.gitBaseline ?? null);
          const diff = await collectWorkspaceDiff(thread.cwd, undefined, {
            ...parseDiffQuery(url),
            baseline: thread.gitBaseline ?? null,
          });
          json(res, 200, diff);
          return true;
        }
        if (action === 'messages' && req.method === 'POST') {
          const body = await readJsonBody(req, MAX_UPLOAD_JSON_BYTES);
          const text = typeof body.text === 'string' ? body.text : '';
          const mode = body.mode === 'chat' || body.mode === 'major' || body.mode === 'pipeline' || body.mode === 'autopilot' ? (body.mode as ThreadMode) : undefined;
          const model = typeof body.model === 'string' ? body.model : undefined;
          const document = parseAttachedDocument(body.document);
          const references = Array.isArray(body.references)
            ? body.references.filter((r): r is { id: string; title: string; summary: string } =>
                Boolean(r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string' && typeof (r as { title?: unknown }).title === 'string'))
            : undefined;
          const thread = studio.sendMessage(id, { text, mode, model, document, references });
          json(res, 202, thread);
          return true;
        }
        if (action === 'rework' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const note = typeof body.text === 'string' ? body.text : '';
          const thread = studio.reworkThread(id, note);
          json(res, 202, thread);
          return true;
        }
        if (action === 'resume' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const note = typeof body.text === 'string' ? body.text : '';
          const extendRounds = typeof body.extendRounds === 'number' ? body.extendRounds : 2;
          const thread = studio.resumeThread(id, note, extendRounds);
          json(res, 202, thread);
          return true;
        }
        if (action === 'cancel' && req.method === 'POST') {
          const thread = studio.cancelThread(id);
          json(res, 200, thread);
          return true;
        }
        if (action === 'push' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const msg = typeof body.message === 'string' ? body.message : undefined;
          const thread = await studio.pushThread(id, msg);
          json(res, 200, thread);
          return true;
        }
        if (action === 'summarize' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const force = typeof body.force === 'boolean' ? body.force : true;
          const thread = await studio.summarizeThread(id, force);
          json(res, 200, thread);
          return true;
        }
      }

      const artifactMatch = /^\/api\/studio\/threads\/([^/]+)\/artifacts\/([^/]+)$/u.exec(pathname);
      if (artifactMatch?.[1] && artifactMatch[2] && req.method === 'GET') {
        json(res, 200, studio.readArtifact(artifactMatch[1], artifactMatch[2]));
        return true;
      }

      if (pathname === '/api/studio/legacy/overview' && req.method === 'GET') {
        json(res, 200, getLegacyOverview(config.archiveHome));
        return true;
      }

      if (pathname === '/api/studio/legacy/notes' && req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? 60);
        const offset = Number(url.searchParams.get('offset') ?? 0);
        json(res, 200, listLegacyNotes(config.archiveHome, {
          q: url.searchParams.get('q') ?? undefined,
          projectId: url.searchParams.get('projectId') ?? undefined,
          limit: Number.isFinite(limit) ? limit : 60,
          offset: Number.isFinite(offset) ? offset : 0,
        }));
        return true;
      }

      if (pathname === '/api/studio/legacy/todos' && req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? 120);
        json(res, 200, listLegacyTodos(config.archiveHome, {
          q: url.searchParams.get('q') ?? undefined,
          done: url.searchParams.get('done') ?? undefined,
          projectId: url.searchParams.get('projectId') ?? undefined,
          limit: Number.isFinite(limit) ? limit : 120,
        }));
        return true;
      }

      if (pathname === '/api/studio/legacy/sessions' && req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit') ?? 80);
        json(res, 200, listLegacySessions(config.archiveHome, {
          q: url.searchParams.get('q') ?? undefined,
          limit: Number.isFinite(limit) ? limit : 80,
        }));
        return true;
      }

      const legacySessionMatch = /^\/api\/studio\/legacy\/sessions\/([^/]+)$/u.exec(pathname);
      if (legacySessionMatch?.[1] && req.method === 'GET') {
        const detail = readLegacySessionDigest(config.archiveHome, legacySessionMatch[1]);
        if (!detail) {
          json(res, 404, { error: '未找到该历史会话记录' });
          return true;
        }
        json(res, 200, detail);
        return true;
      }

      json(res, 404, { error: 'Studio 接口不存在' });
      return true;
    } catch (error) {
      if (res.headersSent || res.destroyed) return true;
      if (error instanceof StudioError || error instanceof ProjectManagerError || error instanceof ProjectCatalogError || error instanceof LiveInteractionError || error instanceof AgentDocsError || error instanceof QaTemplateError || error instanceof AgentPluginError || error instanceof DshPluginError || error instanceof DirectorError || error instanceof VoiceLiveAddonError) {
        json(res, error.status, { error: error.message });
      } else {
        json(res, 500, { error: error instanceof Error ? error.message : '服务器处理失败' });
      }
      return true;
    }
  };
}

export function acceptHmrTelemetry(monitor: LiveWorkspaceMonitor, body: Record<string, unknown>): HmrEvent {
  const kindRaw = body.kind;
  const kind: HmrEvent['kind'] =
    kindRaw === 'update' || kindRaw === 'full-reload' || kindRaw === 'error' || kindRaw === 'connected' || kindRaw === 'file-change'
      ? kindRaw
      : 'update';
  const modules = Array.isArray(body.modules)
    ? body.modules.filter((m): m is string => typeof m === 'string')
    : [];
  const summary = typeof body.summary === 'string' && body.summary.trim()
    ? body.summary.trim()
    : `HMR ${kind} (${modules.length} 个模块)`;
  return monitor.recordHmr({
    kind,
    summary,
    modules,
    cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
    durationMs: typeof body.durationMs === 'number' ? body.durationMs : undefined,
  });
}
