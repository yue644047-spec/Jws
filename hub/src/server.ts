import { Operations } from './lifecycle.ts';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config.ts';
import { ConflictError, Store } from './store.ts';
import type { Ack, Item, NewItem } from './store.ts';
import { InputError, validateItem } from './validation.ts';
import { Processor } from './processor.ts';
import { CodeClipboard } from './clipboard.ts';
import type { ClipboardWriter } from './clipboard.ts';
import { AssistantError, AssistantService } from './assistant/service.ts';
import { ReminderScheduler } from './assistant/reminders.ts';
import { notifyWindows } from './assistant/notify.ts';
import type { Notifier } from './assistant/notify.ts';
import { WorkError, WorkService } from './runtime/service.ts';
import { OkxMonitor } from './external/okx.ts';
import { CryptoError, CryptoService } from './crypto/service.ts';
import type { CryptoOptions } from './crypto/service.ts';
import { MobileError, MobileService } from './mobile/service.ts';
import { AudioError, AudioIngestService, detectTianxuanWake } from './audio/service.ts';
import type { AudioTranscriber } from './audio/types.ts';
import { KnowledgeBrainService, runBrainBackfill } from './brain/index.ts';
import type { BrainEntryKind, BrainScopeType } from './brain/index.ts';
import { handleUnifiedCommand } from './command/router.ts';
import type { CommandDevice, CommandModality } from './command/router.ts';

const MAX_BODY = 20 * 1024 * 1024;
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(value));
}
function secretEqual(candidate: string, token: string): boolean {
  const a = Buffer.from(candidate), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
function authorized(req: IncomingMessage, token: string): boolean {
  const candidate = req.headers.authorization?.replace(/^Bearer /, '') ?? req.headers['x-jws-token'];
  return typeof candidate === 'string' && secretEqual(candidate, token);
}
async function rawBody(req: IncomingMessage, maxBytes = MAX_BODY): Promise<Buffer> {
  if (Number(req.headers['content-length']) > maxBytes) throw Object.assign(new Error('请求过大'), { status: 413 });
  return new Promise<Buffer>((resolve, reject) => {
    let chunks: Buffer[] = [];
    let length = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      length += chunk.length;
      if (length > maxBytes) {
        rejected = true;
        chunks = [];
        reject(Object.assign(new Error('请求超过上限'), { status: 413 }));
      } else chunks.push(chunk);
    });
    req.on('end', () => { if (!rejected) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
    req.on('aborted', () => reject(new InputError('请求被中断')));
  });
}
async function body(req: IncomingMessage, maxBytes=MAX_BODY): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new InputError('请使用 application/json');
  const bytes = await rawBody(req, maxBytes);
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new InputError('JSON 格式错误'); }
}
async function optionalJsonBody(req: IncomingMessage, maxBytes = MAX_BODY): Promise<unknown> {
  const ct = (req.headers['content-type'] ?? '').trim();
  if (!ct) {
    const bytes = await rawBody(req, maxBytes);
    if (bytes.length === 0) return {};
    try { return JSON.parse(bytes.toString('utf8')); }
    catch { throw new InputError('请使用 application/json'); }
  }
  return body(req, maxBytes);
}
function publicItem(item: Item) { const { receipts: _, ...result } = item; return result; }
function integer(value: string | null, fallback: number, max: number): number {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) throw new InputError('分页参数不正确');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new InputError('分页参数过大');
  return Math.min(parsed, max);
}
export type HubOptions = { writeClipboard?: ClipboardWriter; notify?: Notifier; clock?: () => number; startScheduler?: boolean; fetchJson?: (url: string, signal?: AbortSignal) => Promise<unknown>; crypto?: CryptoOptions; androidApkPath?: string; transcriber?: AudioTranscriber };
export function createHub(cfg: Config, options: HubOptions = {}) {
  const requests = new Operations();
  const incoming = new Map<IncomingMessage, ServerResponse>();
  let stopped = false;
  let started = false;
  let disposal: Promise<void> | undefined;
  const store = new Store(cfg.dataDir, options.clock);
  const mobile=new MobileService(cfg,options.clock),mobileAdminToken=randomBytes(32).toString('base64url');
  const assistant = new AssistantService(store, { timeZone: cfg.timeZone, quietHours: cfg.quietHours,
    dailyReminderLimit: cfg.dailyReminderLimit, defaultReminderHour: cfg.defaultReminderHour }, options.clock);
  const processor = new Processor(cfg, store, item => assistant.ingest(item, 'model'));
  const reminders = new ReminderScheduler(assistant, async message=>{
    const now=(options.clock??Date.now)();let submitted=false;
    if(mobile.available())submitted=mobile.enqueue({key:'task:'+randomBytes(12).toString('hex'),category:'task',title:message.title.slice(0,180),body:message.text.slice(0,6000),createdAt:now,expiresAt:now+86400000}).queued;
    if(cfg.desktopReminders)try{await(options.notify??notifyWindows)(message);submitted=true;}catch{if(!submitted)throw new Error('提醒请求失败');}
    if(!submitted)throw new Error('没有可用提醒通道');
  },()=>cfg.desktopReminders||mobile.available());
  const clipboard = new CodeClipboard(cfg.copyVerificationCodes, options.writeClipboard);
  const work = new WorkService(store, assistant, cfg, options.clock);
  const brain = new KnowledgeBrainService({
    dataDir: cfg.dataDir,
    mysqlUrl: process.env.JWS_MYSQL_URL,
    ollamaUrl: cfg.enableAi ? cfg.ollamaUrl : undefined,
    embeddingModel: process.env.JWS_EMBEDDING_MODEL,
    clock: options.clock,
  });
  const cryptoAgent = new CryptoService(cfg, store, {clock:options.clock,notify:options.notify??notifyWindows,mobile:notice=>mobile.enqueue(notice),mobileAvailable:()=>mobile.available(),mobileEligible:at=>mobile.eligible(at),...options.crypto});
  mobile.setCryptoPolicy(()=>cryptoAgent.notificationPolicy());
  // All crypto notifications share one durable outbox, mute switch and budget.
  const external = new OkxMonitor(cfg.dataDir, store, cfg.external, {
    notify: async () => undefined,
    onItem: itemId => {
      const item = store.get(itemId);
      if (!item) return;
      try { assistant.ingest(item); }
      catch { assistant.lastError = '外部来源已保存，事项提取尚未完成'; }
      processor.enqueue(itemId);
      if(cfg.external.notify)void cryptoAgent.marketAlert(itemId).catch(()=>{assistant.lastError='行情来源已保存，币圈预警入队失败';});
    },
    clock: options.clock,
    quietHours: cfg.quietHours,
    timeZone: cfg.timeZone,
    fetchJson: options.fetchJson
  });
  function accepted(result: { ack: { id: string }; isNew: boolean }): void {
    try { assistant.ingest(store.get(result.ack.id)!); }
    catch { assistant.lastError = '来源已保存，任务提取尚未完成，将重试'; }
    if (!result.isNew) return;
    clipboard.offer(store.get(result.ack.id)!);
    processor.enqueue(result.ack.id);
  }
  function receiveRecord(input: NewItem) {
    const result = store.receive(input);
    accepted(result);
    return result;
  }
  /** Validate and archive a source, then enqueue the same processing used by phone ingress. */
  const receive = (input: unknown): Ack => receiveRecord(validateItem(input)).ack;
  const audio = new AudioIngestService(cfg.dataDir, {
    clock: options.clock,
    transcriber: options.transcriber,
    onTranscriptReady: async session => {
      if (!session.transcript) return;
      const ack = receive({
        kind: 'voice',
        source: session.source,
        device: session.device,
        clientId: 'audio-session:' + session.id,
        title: session.title,
        text: session.transcript,
        createdAt: session.createdAt,
      });
      const cmd = session.mode === 'voice-command'
        ? session.transcript.trim()
        : detectTianxuanWake(session.transcript);
      if (cmd) {
        const commandRes = await handleUnifiedCommand(
          {
            clientId: 'audio-cmd:' + session.id,
            device: session.source === 'harmonyos' ? 'harmonyos' : 'desktop',
            modality: 'voice',
            text: cmd,
          },
          { brain, assistant, work, clock: options.clock },
        );
        return {
          itemId: ack.id,
          wakeCommandTriggered: true,
          wakeCommandSummary: commandRes.summary,
        };
      }
      return { itemId: ack.id, wakeCommandTriggered: false };
    },
  });
  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (stopped) { json(res, 503, { error: '个人总控正在停止' }); return; }
    try {
      const path = new URL(req.url ?? '/', 'http://localhost');
      if (path.pathname === '/api/health' && req.method === 'GET') {
        json(res, 200, { ok: true, version: '0.10.0', protocol: 'jws-push-v1', durableAck: true }); return;
      }
      if(path.pathname==='/api/mobile/pair'&&req.method==='POST'){json(res,200,mobile.pair(await body(req,8192),req.socket.remoteAddress??''));return;}
      if(path.pathname==='/api/mobile/android.apk'&&['GET','HEAD'].includes(req.method??'')){
        const apk=options.androidApkPath ? resolve(options.androidApkPath) : resolve(import.meta.dirname,'../../artifacts/android/Jws-android-debug.apk');
        if(!existsSync(apk)){json(res,404,{error:'安卓更新包尚未构建'});return;}
        const size=statSync(apk).size;
        if(size<1000||size>30*1024*1024){json(res,503,{error:'安卓更新包无效，请重新构建'});return;}
        res.writeHead(200,{'content-type':'application/vnd.android.package-archive','content-length':size,'content-disposition':'attachment; filename="Jws-android-0.3.0.apk"','cache-control':'no-store','x-content-type-options':'nosniff'});
        if(req.method==='HEAD')res.end();else await pipeline(createReadStream(apk), res);
        return;
      }
      if(path.pathname==='/api/mobile/deliveries'&&req.method==='GET'){
        const controller=new AbortController();res.on('close',()=>controller.abort());
        const result=await mobile.poll(req.headers.authorization?.replace(/^Bearer /,'')??'',{deviceId:path.searchParams.get('deviceId')??'',at:Number(path.searchParams.get('at')),nonce:path.searchParams.get('nonce')??'',proof:typeof req.headers['x-jws-proof']==='string'?req.headers['x-jws-proof']:'',waitMs:integer(path.searchParams.get('waitMs'),15000,15000)},controller.signal);if(!res.destroyed)json(res,200,result);return;
      }
      if(path.pathname==='/api/mobile/ack'&&req.method==='POST'){json(res,200,mobile.ack(req.headers.authorization?.replace(/^Bearer /,'')??'',await body(req,4096)));return;}
      if (!authorized(req, cfg.token)) { json(res, 401, { error: '接收密钥不正确' }); return; }
      // 身份接口：供同机工作台确认“占用该端口的进程确实是同一数据目录的 Hub”，
      // 从而决定是复用其知识大脑还是停止共享写入。必须通过 token 鉴权后才可访问。
      if (path.pathname === '/api/identity' && req.method === 'GET') {
        json(res, 200, {
          ok: true,
          service: 'jws-hub',
          version: '0.10.0',
          dataDir: resolve(cfg.dataDir),
          pid: process.pid,
        });
        return;
      }
      if(path.pathname.startsWith('/api/mobile/admin')){
        const desktopKey=req.headers['x-jws-desktop-admin'];const valid=typeof desktopKey==='string'&&secretEqual(desktopKey,mobileAdminToken);if(!valid){json(res,403,{error:'设备管理仅允许本机工作台访问'});return;}
        if(path.pathname==='/api/mobile/admin'&&req.method==='GET'){json(res,200,mobile.status());return;}
        if(path.pathname==='/api/mobile/admin/settings'&&req.method==='POST'){json(res,200,mobile.settings(await body(req,4096)));return;}
        if(path.pathname==='/api/mobile/admin/pair'&&req.method==='POST'){json(res,201,mobile.issuePair(await body(req,4096)));return;}
        const action=path.pathname.match(/^\/api\/mobile\/admin\/devices\/([a-f0-9]{32})\/(test|revoke)$/);if(action&&req.method==='POST'){await body(req,4096);json(res,200,action[2]==='test'?mobile.test(action[1]):mobile.revoke(action[1]));return;}
        json(res,404,{error:'手机管理接口不存在'});return;
      }
      if (path.pathname === '/api/items' && req.method === 'POST') {
        const result = receiveRecord(validateItem(await body(req)));
        json(res, result.isNew ? 201 : 200, result.ack);
        return;
      }
      if (path.pathname === '/api/items/bulk' && req.method === 'POST') {
        const input = await body(req);
        if (!Array.isArray(input) || input.length < 1 || input.length > 100) throw new InputError('批量提交需为 1–100 条数组');
        const validated = input.map(validateItem);
        const results = validated.map(row => {
          try {
            const result = receiveRecord(row);
            return { ...result.ack, code: 200 };
          } catch (error) {
            if (error instanceof ConflictError) return { accepted: false, clientId: row.clientId, device: row.device, code: 409, error: error.message };
            throw error;
          }
        });
        json(res, 200, { results }); return;
      }
      if (path.pathname === '/api/items' && req.method === 'GET') {
        const result = store.list(integer(path.searchParams.get('limit'), 50, 200),
          integer(path.searchParams.get('offset'), 0, Number.MAX_SAFE_INTEGER), {
            kind: path.searchParams.get('kind') ?? undefined, status: path.searchParams.get('status') ?? undefined,
            q: path.searchParams.get('q') ?? undefined });
        json(res, 200, { ...result, items: result.items.map(publicItem) }); return;
      }
      if (path.pathname === '/api/stats' && req.method === 'GET') { json(res, 200, store.stats()); return; }
      if (path.pathname === '/api/assistant' && req.method === 'GET') {
        json(res, 200, { ...assistant.overview(), memories: assistant.memories(), sources: store.stats(),
          settings: { timeZone: cfg.timeZone, quietHours: cfg.quietHours, dailyReminderLimit: cfg.dailyReminderLimit,
            desktopReminders: cfg.desktopReminders, demo: cfg.demo }, reminderError: reminders.lastError }); return;
      }
      if (path.pathname === '/api/tasks' && req.method === 'POST') { json(res, 201, assistant.create(await body(req))); return; }
      if (path.pathname === '/api/tasks' && req.method === 'GET') {
        json(res, 200, { tasks: assistant.list({ status: path.searchParams.get('status') ?? undefined, q: path.searchParams.get('q') ?? undefined }) }); return;
      }
      if (path.pathname === '/api/memory' && req.method === 'GET') { json(res, 200, assistant.memories()); return; }
      if (path.pathname === '/api/brain/stats' && req.method === 'GET') {
        json(res, 200, await brain.stats()); return;
      }
      if (path.pathname === '/api/brain/entries' && req.method === 'GET') {
        const scopeType = path.searchParams.get('scopeType') as BrainScopeType | null;
        const scopeId = path.searchParams.get('scopeId') ?? undefined;
        const kind = path.searchParams.get('kind') as BrainEntryKind | null;
        await brain.init();
        const entries = await brain.storage.listEntries({
          ...(scopeType ? { scopeType } : {}),
          ...(scopeId ? { scopeId } : {}),
          ...(kind ? { kind } : {}),
          status: 'active',
        });
        json(res, 200, { entries }); return;
      }
      if (path.pathname === '/api/brain/entries' && req.method === 'POST') {
        const input = await body(req);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('知识条目必须是 JSON 对象');
        const row = input as Record<string, unknown>;
        const scopeType = row.scopeType === 'global' || row.scopeType === 'domain' || row.scopeType === 'project' ? row.scopeType : 'global';
        const kind = (['fact', 'lesson', 'preference', 'knowledge', 'episode', 'entity'].includes(String(row.kind)) ? row.kind : 'knowledge') as BrainEntryKind;
        const created = await brain.remember({
          scopeType,
          scopeId: typeof row.scopeId === 'string' ? row.scopeId : undefined,
          kind,
          title: typeof row.title === 'string' ? row.title : '',
          content: typeof row.content === 'string' ? row.content : '',
          tags: Array.isArray(row.tags) ? row.tags.filter((t): t is string => typeof t === 'string') : [],
          entities: Array.isArray(row.entities) ? row.entities.filter((t): t is string => typeof t === 'string') : [],
        });
        json(res, 201, created); return;
      }
      if (path.pathname === '/api/brain/recall' && req.method === 'POST') {
        const input = await body(req);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('检索请求必须是 JSON 对象');
        const row = input as Record<string, unknown>;
        if (typeof row.query !== 'string' || !row.query.trim() || row.query.length > 8000) throw new InputError('检索内容需为 1–8000 个字符');
        const result = await brain.recall({
          query: typeof row.query === 'string' ? row.query : '',
          projectId: typeof row.projectId === 'string' ? row.projectId : undefined,
          domainId: typeof row.domainId === 'string' ? row.domainId : undefined,
          crossProjects: Array.isArray(row.crossProjects) ? row.crossProjects.filter((p): p is string => typeof p === 'string') : undefined,
          graphHops: row.graphHops === 0 || row.graphHops === 1 || row.graphHops === 2 ? row.graphHops : 1,
          tokenBudget: typeof row.tokenBudget === 'number' ? row.tokenBudget : undefined,
        });
        json(res, 200, result); return;
      }
      const brainEntryRoute = path.pathname.match(/^\/api\/brain\/entries\/([a-zA-Z0-9_-]{1,100})$/);
      if (brainEntryRoute && req.method === 'GET') {
        await brain.init();
        const entry = await brain.storage.getEntry(brainEntryRoute[1]);
        if (!entry) { json(res, 404, { error: '知识原文不存在' }); return; }
        if (entry.status !== 'active') { json(res, 410, { error: '该知识原文已归档或替换，请重新整理引用' }); return; }
        json(res, 200, entry); return;
      }
      if (path.pathname === '/api/brain/graph' && req.method === 'GET') {
        const scopeType = path.searchParams.get('scopeType') as BrainScopeType | null;
        const scopeId = path.searchParams.get('scopeId') ?? undefined;
        json(res, 200, await brain.getGraph({
          ...(scopeType ? { scopeType } : {}),
          ...(scopeId ? { scopeId } : {}),
        })); return;
      }
      if (path.pathname === '/api/brain/promote' && req.method === 'POST') {
        const input = await body(req);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('升格请求必须是 JSON 对象');
        const row = input as Record<string, unknown>;
        if (typeof row.entryId !== 'string' || !row.entryId.trim()) throw new InputError('缺少 entryId');
        const targetScopeType = row.targetScopeType === 'domain' ? 'domain' : 'global';
        const promoted = await brain.promoteLesson(
          row.entryId,
          targetScopeType,
          typeof row.targetScopeId === 'string' ? row.targetScopeId : undefined,
          {
            title: typeof row.title === 'string' ? row.title : undefined,
            content: typeof row.content === 'string' ? row.content : undefined,
          },
        );
        json(res, 201, promoted); return;
      }
      if (path.pathname === '/api/brain/backfill' && req.method === 'POST') {
        const jwsRoot = resolve(import.meta.dirname, '..', '..');
        const summary = await runBrainBackfill(brain, { jwsRoot, hubDataDir: cfg.dataDir });
        json(res, 200, summary); return;
      }
      if (path.pathname === '/api/command' && req.method === 'POST') {
        const input = await body(req);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('指令请求必须是 JSON 对象');
        const row = input as Record<string, unknown>;
        const device = (['desktop', 'web', 'android', 'harmonyos'].includes(String(row.device)) ? row.device : 'web') as CommandDevice;
        const modality = (['voice', 'gesture', 'hotkey', 'text'].includes(String(row.modality)) ? row.modality : 'text') as CommandModality;
        const text = typeof row.text === 'string' ? row.text : '';
        if (!text.trim()) throw new InputError('请提供指令文本');
        const activeContext = row.activeContext && typeof row.activeContext === 'object' && !Array.isArray(row.activeContext)
          ? (row.activeContext as { projectId?: string; domainId?: string; clipboard?: string; recentItemIds?: string[] })
          : undefined;
        const response = await handleUnifiedCommand(
          {
            clientId: typeof row.clientId === 'string' ? row.clientId : undefined,
            device,
            modality,
            text,
            activeContext,
          },
          { brain, assistant, work, clock: options.clock },
        );
        json(res, 200, response); return;
      }
      if (path.pathname === '/api/external' && req.method === 'GET') { json(res, 200, external.status()); return; }
      if (path.pathname === '/api/crypto' && req.method === 'GET') { json(res, 200, cryptoAgent.status()); return; }
      if (path.pathname === '/api/crypto/check' && req.method === 'POST') { json(res, 202, {run:cryptoAgent.requestCheck()}); return; }
      if (path.pathname === '/api/crypto/settings' && req.method === 'POST') { json(res, 200, cryptoAgent.settings(await body(req))); return; }
      const cryptoReport = path.pathname.match(/^\/api\/crypto\/reports\/([a-f0-9]{24})$/);
      if (cryptoReport && req.method === 'GET') { json(res, 200, cryptoAgent.report(cryptoReport[1])); return; }
      const cryptoAlert = path.pathname.match(/^\/api\/crypto\/alerts\/([a-f0-9]{24})\/read$/);
      if (cryptoAlert && req.method === 'POST') { json(res, 200, cryptoAgent.readAlert(cryptoAlert[1])); return; }
      if (path.pathname === '/api/work' && req.method === 'GET') { json(res, 200, work.overview()); return; }
      if (path.pathname === '/api/work' && req.method === 'POST') {
        const input = await body(req);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('交办内容必须是 JSON 对象');
        const row = input as Record<string, unknown>;
        const text = typeof row.text === 'string' ? row.text : '';
        const itemId = typeof row.itemId === 'string' ? row.itemId : '';
        if (!text.trim() && !itemId) throw new InputError('请写一句要办的事，或指定一条来源');
        const task = work.submit({ text, itemId });
        json(res, 202, { id: task.id, status: task.status, title: task.title }); return;
      }
      const workRoute = path.pathname.match(/^\/api\/work\/([a-f0-9]{24})(?:\/(act))?$/);
      if (workRoute && req.method === 'GET' && !workRoute[2]) { json(res, 200, work.view(workRoute[1])); return; }
      if (workRoute && req.method === 'POST' && workRoute[2] === 'act') {
        const input = await body(req);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('操作内容必须是 JSON 对象');
        const row = input as Record<string, unknown>;
        const action = typeof row.action === 'string' ? row.action : '';
        const actionId = typeof row.actionId === 'string' ? row.actionId : '';
        json(res, 200, work.act(workRoute[1], { action, actionId })); return;
      }
      const artifactRoute = path.pathname.match(/^\/api\/work\/([a-f0-9]{24})\/artifacts\/([a-f0-9]{24})$/);
      if (artifactRoute && req.method === 'GET') {
        if (!work.store.get(artifactRoute[1])) { json(res, 404, { error: '这次协作不存在' }); return; }
        json(res, 200, work.artifact(artifactRoute[2])); return;
      }
      if (path.pathname === '/api/assistant/check' && req.method === 'POST') {
        await reminders.tick(); json(res, 200, assistant.overview()); return;
      }
      const taskRoute = path.pathname.match(/^\/api\/tasks\/([a-f0-9]{24})$/);
      if (taskRoute && req.method === 'GET') { json(res, 200, assistant.get(taskRoute[1])); return; }
      if (taskRoute && req.method === 'PATCH') {
        const input = await body(req);
        const task = input && typeof input === 'object' && !Array.isArray(input) && (input as Record<string, unknown>).action === 'prepare'
          ? await assistant.prepareWithKnowledge(taskRoute[1], input, brain) : assistant.act(taskRoute[1], input);
        try { assistant.exportBrief(); } catch { assistant.lastError = '任务已保存，今日简报暂未导出'; }
        json(res, 200, task); return;
      }
      if (path.pathname === '/api/capture/status' && req.method === 'GET') {
        json(res, 200, { clipboard: clipboard.status() }); return;
      }
      const itemRoute = path.pathname.match(/^\/api\/items\/([a-z0-9]+)(\/retry)?$/);
      if (itemRoute) {
        const item = store.get(itemRoute[1]);
        if (!item) { json(res, 404, { error: '条目不存在' }); return; }
        if (!itemRoute[2] && req.method === 'GET') { json(res, 200, publicItem(item)); return; }
        if (itemRoute[2] && req.method === 'POST') {
          if (item.status === 'processing') { json(res, 409, { error: '条目正在处理' }); return; }
          store.update(item.id, { status: 'new', error: null });
          processor.enqueue(item.id);
          json(res, 202, { id: item.id, status: 'new' }); return;
        }
      }
      if (path.pathname === '/api/audio/sessions' && req.method === 'GET') {
        json(res, 200, { sessions: audio.list(integer(path.searchParams.get('limit'), 50, 200)) }); return;
      }
      if (path.pathname === '/api/audio/sessions' && req.method === 'POST') {
        const out = audio.startSession(await body(req));
        json(res, out.created ? 201 : 200, out); return;
      }
      const audioRoute = path.pathname.match(/^\/api\/audio\/sessions\/([a-f0-9]{24})(?:\/(chunks|finish|transcript|file))?$/);
      if (audioRoute) {
        const sessionId = audioRoute[1]!;
        const sub = audioRoute[2];
        if (!sub && req.method === 'GET') {
          const session = audio.get(sessionId);
          if (!session) { json(res, 404, { error: '录音会话不存在' }); return; }
          json(res, 200, session); return;
        }
        if (sub === 'chunks' && req.method === 'POST') {
          const ct = (req.headers['content-type'] ?? '').toLowerCase();
          if (ct.startsWith('application/octet-stream')) {
            const bytes = await rawBody(req, 4 * 1024 * 1024);
            const seqRaw = req.headers['x-jws-seq'];
            const seqStr = Array.isArray(seqRaw) ? seqRaw[0] : seqRaw;
            if (!seqStr || !/^\d+$/.test(seqStr)) throw new AudioError(400, '缺少有效的 x-jws-seq 请求头');
            const shaRaw = req.headers['x-jws-sha256'];
            const durRaw = req.headers['x-jws-duration-ms'];
            const result = audio.appendChunk(sessionId, {
              seq: Number(seqStr),
              bytes,
              sha256: typeof shaRaw === 'string' ? shaRaw : undefined,
              durationMs: typeof durRaw === 'string' && /^\d+$/.test(durRaw) ? Number(durRaw) : undefined,
            });
            json(res, result.duplicate ? 200 : 201, result); return;
          }
          const input = await body(req);
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AudioError(400, '分片请求必须是 JSON 对象');
          const row = input as Record<string, unknown>;
          const b64 = typeof row.dataBase64 === 'string' ? row.dataBase64 : '';
          if (!b64) throw new AudioError(400, '缺少 dataBase64 音频数据');
          const result = audio.appendChunk(sessionId, {
            seq: typeof row.seq === 'number' ? row.seq : Number(row.seq),
            bytes: Buffer.from(b64, 'base64'),
            sha256: typeof row.sha256 === 'string' ? row.sha256 : undefined,
            durationMs: typeof row.durationMs === 'number' ? row.durationMs : undefined,
            partialTranscript: typeof row.partialTranscript === 'string' ? row.partialTranscript : undefined,
          });
          json(res, result.duplicate ? 200 : 201, result); return;
        }
        if (sub === 'finish' && req.method === 'POST') {
          const session = await audio.finishSession(sessionId, await optionalJsonBody(req));
          json(res, 200, session); return;
        }
        if (sub === 'transcript' && req.method === 'POST') {
          const session = await audio.submitTranscript(sessionId, await body(req));
          json(res, 200, session); return;
        }
        if (sub === 'file' && req.method === 'GET') {
          const file = audio.getFile(sessionId);
          if (!file) { json(res, 404, { error: '合成音频文件尚未生成' }); return; }
          res.writeHead(200, {
            'content-type': file.contentType,
            'content-length': file.bytes.length,
            'content-disposition': `inline; filename="${file.fileName}"`,
            'x-content-type-options': 'nosniff',
          });
          res.end(file.bytes); return;
        }
      }
      if (path.pathname.startsWith('/api/raw/') && req.method === 'GET') {
        const name = path.pathname.slice('/api/raw/'.length);
        const bytes = store.raw(name);
        if (!bytes) { json(res, 404, { error: '文件不存在' }); return; }
        res.writeHead(200, { 'content-type': name.endsWith('.png') ? 'image/png' : 'image/jpeg', 'x-content-type-options': 'nosniff' });
        res.end(bytes); return;
      }
      json(res, 404, { error: '接口不存在' });
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof AudioError) json(res, error.status, error.missingSeqs ? { error: error.message, missingSeqs: error.missingSeqs } : { error: error.message });
      else if (error instanceof AssistantError || error instanceof WorkError || error instanceof CryptoError || error instanceof MobileError) json(res, error.status, { error: error.message });
      else if (error instanceof InputError) json(res, 400, { error: error.message });
      else if (error instanceof ConflictError) json(res, 409, { error: error.message });
      else if (error instanceof Error && 'status' in error && error.status === 413) json(res, 413, { error: '请求超过 20 MiB' });
      else json(res, 500, { error: '接收失败，手机应保留原记录并重试' });
    }
  };
  const handle = (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    incoming.set(req, res);
    return requests.track(handleRequest(req, res).finally(() => { incoming.delete(req); }));
  };
  const server = createServer((req, res) => { void handle(req, res); });
  server.requestTimeout = 30_000;
  const start = (): void => {
    if (stopped) throw new Error('已停止的个人总控不能重新启动');
    if (started) return;
    started = true;
    reminders.start(); work.start(); external.start(); cryptoAgent.start();
  };
  const dispose = (): Promise<void> => {
    if (disposal) return disposal;
    stopped = true;
    const errors: unknown[] = [];
    for (const stop of [() => processor.stop(), () => clipboard.stop(), () => reminders.stop(), () => work.stop(),
      () => external.stop(), () => cryptoAgent.stop(), () => mobile.stop()]) {
      try { stop(); } catch (error) { errors.push(error); }
    }
    for (const [req, res] of incoming) { res.destroy(); if (!req.complete) req.destroy(); }
    const listener = server.listening ? new Promise<void>((resolveClose, rejectClose) => {
      server.close(error => error ? rejectClose(error) : resolveClose());
      server.closeAllConnections();
    }) : Promise.resolve();
    disposal = (async () => {
      const settled = await Promise.allSettled([listener, processor.dispose(), clipboard.dispose(), reminders.dispose(), work.dispose(), external.dispose(), cryptoAgent.dispose(), brain.dispose()]);
      await requests.idle();
      for (const result of settled) if (result.status === 'rejected') errors.push(result.reason);
      if (errors.length) throw new AggregateError(errors, '个人总控停止时部分状态未能保存');
    })();
    return disposal;
  };
  server.on('close', () => { void dispose(); });
  assistant.reconcile();
  assistant.exportBrief();
  if (options.startScheduler !== false) server.once('listening', start);
  processor.recover();
  return { handle, receive, start, stop: dispose, dispose, server, store, assistant, reminders, work, external, cryptoAgent, brain, mobile, audio, mobileAdminToken };
}
