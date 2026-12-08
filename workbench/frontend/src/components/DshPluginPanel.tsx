import { useEffect, useState } from 'react';
import { studioApi } from '../api';
import type { DshBundleView, DshMarketEntry, DshMarketPage, DshMarketVersion, DshSnapshot } from '../../../shared/dsh-plugins';
import '../styles/plugins.css';

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'DSH 插件操作失败';
  return message.includes('接口不存在') ? 'DSH 插件接口尚未加载，请重启工作台后重试。' : message;
}

function incompatible(version: DshMarketVersion | null): boolean {
  const compatibility = version?.compatibility;
  if (!compatibility || typeof compatibility !== 'object') return false;
  const record = compatibility as { compatible?: unknown; supported?: unknown };
  return record.compatible === false || record.supported === false;
}

export function DshPluginPanel() {
  const [snapshot, setSnapshot] = useState<DshSnapshot | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [indexInput, setIndexInput] = useState('');
  const [installSpec, setInstallSpec] = useState('');
  const [index, setIndex] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<DshMarketPage | null>(null);
  const [searching, setSearching] = useState(false);

  const load = () => {
    setError(''); setBusy(true);
    void studioApi.dshSnapshot().then(value => {
      setSnapshot(value);
      setIndex(current => current && value.indexes.some(item => item.url === current) ? current : value.indexes[0]?.url ?? '');
    }).catch(reason => setError(describeError(reason))).finally(() => setBusy(false));
  };
  useEffect(() => {
    let alive = true;
    void studioApi.dshSnapshot().then(value => {
      if (!alive) return;
      setSnapshot(value);
      setIndex(value.indexes[0]?.url ?? '');
    }).catch(reason => { if (alive) setError(describeError(reason)); });
    return () => { alive = false; };
  }, []);

  const apply = (action: () => Promise<{ snapshot: DshSnapshot; message: string }>, after?: () => void) => {
    setBusy(true); setError(''); setNotice('');
    void action().then(value => {
      setSnapshot(value.snapshot);
      setNotice(value.message);
      setIndex(current => current && value.snapshot.indexes.some(item => item.url === current) ? current : value.snapshot.indexes[0]?.url ?? '');
      after?.();
    }).catch(reason => setError(describeError(reason))).finally(() => setBusy(false));
  };

  const running = snapshot?.status.state === 'running';
  const starting = snapshot?.status.state === 'starting';
  const indexes = snapshot?.indexes ?? [];
  const addIndex = () => {
    const url = indexInput.trim();
    if (!url) { setError('请填写索引 JSON 地址'); return; }
    apply(() => studioApi.dshSetIndexes([...indexes.map(item => item.url), url]), () => setIndexInput(''));
  };
  const removeIndex = (url: string) => {
    apply(() => studioApi.dshSetIndexes(indexes.map(item => item.url).filter(item => item !== url)), () => setPage(null));
  };
  const search = (offset = 0) => {
    if (!index) { setError('请先添加并选择索引源'); return; }
    setSearching(true); setError('');
    void studioApi.dshMarket(index, query, offset).then(setPage).catch(reason => setError(describeError(reason))).finally(() => setSearching(false));
  };
  const installFromMarket = (entry: DshMarketEntry) => {
    const target = entry.defaultVersion?.install.spec;
    if (!target) { setError('该条目没有与当前 DSH 兼容的默认版本'); return; }
    if (!window.confirm(`即将从索引源安装「${entry.title}」${entry.defaultVersion?.version ? ` ${entry.defaultVersion.version}` : ''}。\n\n插件代码会以本机用户权限运行，请只安装你信任的来源。是否继续？`)) return;
    apply(() => studioApi.dshInstall(target));
  };
  const toggleBundle = (bundle: DshBundleView) => {
    const next = !bundle.enabled;
    if (next && !window.confirm(`启用「${bundle.title || bundle.name}」会让该 DSH 插件以本机用户权限加载并运行。\n\n是否继续？`)) return;
    apply(() => studioApi.dshSetBundle(bundle.name, next));
  };
  const installSpecPackage = () => {
    const spec = installSpec.trim();
    if (!spec) { setError('请填写 npm 包名或 https Git 地址'); return; }
    if (!window.confirm(`即将安装「${spec}」并执行其中的插件代码。\n\n第三方代码以本机用户权限运行，请确认来源可信。是否继续？`)) return;
    apply(() => studioApi.dshInstall(spec), () => setInstallSpec(''));
  };
  const installBundle = (bundle: DshBundleView) => {
    const spec = bundle.installTarget?.spec;
    if (!spec) { setError('该插件没有可安装版本'); return; }
    if (!window.confirm(`即将安装「${bundle.title || bundle.name}」并执行其中的插件代码。\n\n第三方代码以本机用户权限运行，请确认来源可信。是否继续？`)) return;
    apply(() => studioApi.dshInstall(spec));
  };
  const removeBundle = (bundle: DshBundleView) => {
    if (!window.confirm(`确定移除「${bundle.title || bundle.name}」及其依赖吗？`)) return;
    apply(() => studioApi.dshRemove(bundle.name));
  };

  const official = (snapshot?.bundles ?? []).filter(bundle => bundle.official && bundle.name !== '@deepseek-ai/dsh-experimental-plugin-market-bundle');
  const thirdParty = (snapshot?.bundles ?? []).filter(bundle => !bundle.official && (bundle.installed || bundle.enabled || bundle.availability === 'profile'));

  return <div className="card-panel plugin-manager dsh-panel">
    <div className="plugin-heading">
      <div>
        <h3>DSH 插件市场</h3>
        <p className="plugin-note">运行独立的 DeepSeek Harness 插件宿主，浏览索引源、安装官方或第三方 DSH 插件，并把插件工具交给工作台 Agent 调用。</p>
      </div>
      <div className="plugin-actions">
        <button type="button" className="btn-outline" disabled={busy} onClick={load}>刷新</button>
        {!running && <button type="button" className="btn-primary" disabled={busy || starting} onClick={() => apply(() => studioApi.dshRuntime('start'))}>{busy ? '正在启动…' : '启动运行时'}</button>}
        {running && <>
          <button type="button" className="btn-outline" disabled={busy} onClick={() => apply(() => studioApi.dshRefresh())}>刷新工具</button>
          <button type="button" className="btn-outline" disabled={busy} onClick={() => apply(() => studioApi.dshRuntime('restart'))}>重启</button>
          <button type="button" className="btn-outline" disabled={busy} onClick={() => apply(() => studioApi.dshRuntime('stop'))}>停止</button>
        </>}
      </div>
    </div>
    {error && <p role="alert" className="plugin-error">{error}</p>}
    {notice && <p className="plugin-note">{notice}</p>}
    {!snapshot && !error && <p className="plugin-note">正在读取 DSH 插件状态…</p>}
    {snapshot && <div className="dsh-status">
      <span className={`dsh-state dsh-state-${snapshot.status.state}`}>{snapshot.status.state === 'running' ? '运行中' : snapshot.status.state === 'starting' ? '启动中' : snapshot.status.state === 'error' ? '启动失败' : '未启动'}</span>
      <span>DSH {snapshot.status.version ?? '未找到'} · {snapshot.pluginTools.length} 个插件工具</span>
      {!snapshot.status.rootAvailable && <span className="plugin-error">未找到 DSH 安装目录：{snapshot.status.dshRoot}</span>}
      {snapshot.status.error && <span className="plugin-error">{snapshot.status.error}</span>}
      {!snapshot.baselineReady && running && <span className="plugin-note">首次启动正在建立工具基线…</span>}
    </div>}

    {running && <>
      <section className="dsh-section">
        <h4>索引源</h4>
        <p className="plugin-note">添加返回 DSH 插件索引 JSON 的 http/https 地址，或把 Git 索引导出为静态 JSON 后发布。索引是第三方内容，安装前请核对来源。</p>
        <div className="dsh-index-list">{indexes.map(item => <span className="dsh-index-chip" key={item.url} title={item.error ?? item.url}>
          {item.title || item.url}
          <button type="button" disabled={busy} aria-label={`移除索引 ${item.url}`} onClick={() => removeIndex(item.url)}>×</button>
        </span>)}</div>
        {indexes.length === 0 && <p className="plugin-note">还没有索引源。</p>}
        <div className="plugin-market-tools">
          <input className="input-box" value={indexInput} onChange={event => setIndexInput(event.target.value)} placeholder="https://example.com/index.json" />
          <button type="button" className="btn-outline" disabled={busy} onClick={addIndex}>添加索引源</button>
        </div>
      </section>

      <section className="dsh-section">
        <h4>从索引发现插件</h4>
        <div className="plugin-market-tools">
          <select className="input-box" value={index} onChange={event => { setIndex(event.target.value); setPage(null); }} aria-label="选择索引源">
            {indexes.map(item => <option key={item.url} value={item.url}>{item.title || item.url}</option>)}
          </select>
          <input className="input-box" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索名称、用途、作者、标签" onKeyDown={event => { if (event.key === 'Enter') search(); }} />
          <button type="button" className="btn-primary" disabled={searching || busy || indexes.length === 0} onClick={() => search()}>{searching ? '搜索中…' : '搜索'}</button>
        </div>
        {page && <p className="plugin-note">共 {page.total} 个结果{page.nextOffset !== null ? `，已显示 ${page.nextOffset} 个` : ''}。</p>}
        {page && page.entries.length === 0 && <p className="plugin-note">该索引没有匹配的插件。</p>}
        <div className="dsh-bundle-grid">{page?.entries.map(entry => <article className="dsh-bundle-card" key={entry.name}>
          <div className="plugin-market-card-head"><strong>{entry.title}</strong><span className="badge-soft">{entry.name}</span></div>
          {entry.description && <p>{entry.description}</p>}
          <div className="plugin-tags">
            {entry.author && <span className="plugin-tag">{entry.author}</span>}
            {entry.defaultVersion && <span className="plugin-tag">{entry.defaultVersion.version}</span>}
            {entry.labels.map(label => <span className="plugin-tag" key={label}>{label}</span>)}
          </div>
          <div className="plugin-market-card-foot">
            {entry.installation !== 'not-installed'
              ? <span className="plugin-installed">已安装</span>
              : <button type="button" className="btn-primary" disabled={busy || incompatible(entry.defaultVersion)} onClick={() => installFromMarket(entry)}>{incompatible(entry.defaultVersion) ? '不兼容当前 DSH' : '安装'}</button>}
          </div>
        </article>)}</div>
        {page !== null && page.nextOffset !== null && <div className="plugin-actions"><button type="button" className="btn-outline" disabled={searching} onClick={() => search(page.nextOffset ?? 0)}>显示更多</button></div>}
      </section>

      <section className="dsh-section">
        <h4>官方可选插件</h4>
        <p className="plugin-note">这些组合包随 DSH 安装提供，启用后会在插件运行时内加载；停用后对应工具从 Agent 目录移除。</p>
        <div className="dsh-bundle-grid">{official.map(bundle => <article className="dsh-bundle-card" key={bundle.name}>
          <div className="plugin-market-card-head"><strong>{bundle.title}</strong><span className="badge-soft">{bundle.enabled ? '已启用' : '未启用'}</span></div>
          <p>{bundle.description || bundle.name}</p>
          <div className="plugin-tags"><span className="plugin-tag">{bundle.name}</span>{bundle.version && <span className="plugin-tag">{bundle.version}</span>}</div>
          {bundle.error && <p className="plugin-error">{bundle.error}</p>}
          <div className="plugin-market-card-foot">
            {bundle.enabled
              ? <button type="button" className="btn-outline" disabled={busy} onClick={() => toggleBundle(bundle)}>停用</button>
              : bundle.installTarget && !bundle.installed
                ? <button type="button" className="btn-primary" disabled={busy} onClick={() => installBundle(bundle)}>安装</button>
                : <button type="button" className="btn-primary" disabled={busy} onClick={() => toggleBundle(bundle)}>启用</button>}
          </div>
        </article>)}</div>
      </section>

      <section className="dsh-section">
        <h4>已安装的第三方插件</h4>
        {thirdParty.length === 0 && <p className="plugin-note">还没有安装第三方插件。</p>}
        <div className="dsh-bundle-grid">{thirdParty.map(bundle => <article className="dsh-bundle-card" key={bundle.name}>
          <div className="plugin-market-card-head"><strong>{bundle.title}</strong><span className="badge-soft">{bundle.enabled ? '已启用' : '已停用'}</span></div>
          <p>{bundle.description || bundle.name}</p>
          <div className="plugin-tags"><span className="plugin-tag">{bundle.name}</span>{bundle.version && <span className="plugin-tag">{bundle.version}</span>}</div>
          {bundle.error && <p className="plugin-error">{bundle.error}</p>}
          <div className="plugin-market-card-foot">
            <button type="button" className={bundle.enabled ? 'btn-outline' : 'btn-primary'} disabled={busy} onClick={() => toggleBundle(bundle)}>{bundle.enabled ? '停用' : '启用'}</button>
            {bundle.removable && <button type="button" className="btn-outline" disabled={busy} onClick={() => removeBundle(bundle)}>移除</button>}
          </div>
        </article>)}</div>
        <div className="plugin-market-tools">
          <input className="input-box" value={installSpec} onChange={event => setInstallSpec(event.target.value)} placeholder="npm 包名、包名@版本，或 https Git 地址" />
          <button type="button" className="btn-primary" disabled={busy} onClick={installSpecPackage}>安装并加载</button>
        </div>
        <p className="plugin-note">第三方插件会在本机以你的用户权限运行，并可能修改 profile 依赖。只安装你信任的来源。</p>
      </section>

      <section className="dsh-section">
        <h4>暴露给 Agent 的 DSH 工具</h4>
        {snapshot.pluginTools.length === 0 && <p className="plugin-note">当前没有第三方插件工具。启用或安装插件后，这里会列出可供 Agent 调用的工具。</p>}
        <div className="dsh-tools">{snapshot.pluginTools.map(name => <span className="plugin-tag" key={name}>dsh_{name}</span>)}</div>
      </section>

      <details className="dsh-log">
        <summary>运行日志</summary>
        <pre>{snapshot.status.logs.length ? snapshot.status.logs.join('\n') : '暂无日志'}</pre>
      </details>
    </>}
    {!running && snapshot && <div className="dsh-section">
      <p className="plugin-note">DSH 插件运行时会启动一个独立的 DeepSeek Harness profile（{snapshot.status.profileDir}）。首次启动需要几秒；启动后可浏览索引、启停官方插件，并从 npm/Git 安装第三方插件。插件代码以本机用户权限运行。</p>
      {snapshot.status.logs.length > 0 && <details className="dsh-log"><summary>上次运行日志</summary><pre>{snapshot.status.logs.join('\n')}</pre></details>}
    </div>}
  </div>;
}
