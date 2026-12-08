import { useEffect, useRef, useState } from 'react';
import { studioApi } from '../api';
import type { PluginMarketCategory, PluginMarketSnapshot, PluginSnapshot, PluginTemplate } from '../../../shared/plugins';
import '../styles/plugins.css';

function describeError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : fallback;
  return message.includes('接口不存在') ? '插件市场接口尚未加载，请重启工作台后重试。' : message;
}

export function PluginManagerPanel() {
  const [snapshot, setSnapshot] = useState<PluginSnapshot | null>(null);
  const [market, setMarket] = useState<PluginMarketSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [category, setCategory] = useState<'all' | PluginMarketCategory>('all');
  const [query, setQuery] = useState('');
  const [template, setTemplate] = useState<PluginTemplate>('workspace_search');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [path, setPath] = useState('');
  const [pattern, setPattern] = useState('**/*.md');
  const [script, setScript] = useState('test');
  const importRef = useRef<HTMLInputElement>(null);
  const reload = () => Promise.all([studioApi.plugins(), studioApi.pluginMarket()]).then(([plugins, marketSnapshot]) => {
    setSnapshot(plugins);
    setMarket(marketSnapshot);
  });
  const load = () => {
    setError(''); setBusy(true);
    void reload().catch(error => setError(describeError(error, '插件状态读取失败'))).finally(() => setBusy(false));
  };
  useEffect(() => {
    let alive = true;
    void Promise.all([studioApi.plugins(), studioApi.pluginMarket()]).then(([plugins, marketSnapshot]) => {
      if (!alive) return;
      setSnapshot(plugins); setMarket(marketSnapshot);
    }).catch(error => { if (alive) setError(describeError(error, '插件状态读取失败')); });
    return () => { alive = false; };
  }, []);
  const act = (action: () => Promise<unknown>) => {
    setBusy(true); setError('');
    void action().then(reload).catch(error => setError(describeError(error, '插件操作失败'))).finally(() => setBusy(false));
  };
  const exportPlugin = (id: string) => {
    setBusy(true); setError('');
    void studioApi.exportPlugin(id).then(value => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url; anchor.download = `${id}.jws-plugin.json`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      URL.revokeObjectURL(url);
    }).catch(error => setError(describeError(error, '插件导出失败'))).finally(() => setBusy(false));
  };
  const importPackage = (file: File) => {
    setBusy(true); setError('');
    void file.text().then(text => {
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { throw new Error('插件包不是有效的 JSON 文件'); }
      return studioApi.importPlugin(parsed);
    }).then(reload).catch(error => setError(describeError(error, '插件导入失败'))).finally(() => setBusy(false));
  };
  const factoryEnabled = snapshot?.plugins.some(plugin => plugin.id === 'factory' && plugin.enabled);
  const keyword = query.trim().toLowerCase();
  const visibleItems = (market?.items ?? []).filter(item => (category === 'all' || item.category === category)
    && (!keyword || [item.name, item.description, ...item.tags].some(value => value.toLowerCase().includes(keyword))));
  const categoryName = (id: PluginMarketCategory) => market?.categories.find(item => item.id === id)?.name ?? id;
  return <div className="card-panel plugin-manager">
    <div className="plugin-heading"><div><h3>插件市场</h3><p className="plugin-note">浏览官方精选插件并一键安装；已安装插件可停用、导出或删除，也能导入本地插件包。{snapshot && ` 已启用 ${snapshot.plugins.filter(plugin => plugin.enabled && plugin.available).length} / ${snapshot.plugins.length} 个。`}</p></div><div className="plugin-actions"><button type="button" className="btn-outline" disabled={busy} onClick={load}>刷新</button><button type="button" className="btn-outline" disabled={busy} onClick={() => importRef.current?.click()}>导入插件包</button><button type="button" className="btn-primary" disabled={busy || !factoryEnabled} onClick={() => setCreating(value => !value)}>{creating ? '收起表单' : '生成插件'}</button></div></div>
    <input ref={importRef} type="file" accept=".json,application/json" hidden onChange={event => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) importPackage(file);
    }} />
    {error && <p role="alert" className="plugin-error">{error}</p>}
    {!snapshot && !error && <p className="plugin-note">正在读取插件状态…</p>}
    <div className="plugin-market">
      <div className="plugin-market-tools">
        <input className="input-box" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索插件名称、用途或标签" aria-label="搜索插件市场" />
        <div className="plugin-categories" role="group" aria-label="插件分类">
          <button type="button" className={category === 'all' ? 'active' : ''} onClick={() => setCategory('all')}>全部</button>
          {market?.categories.map(item => <button type="button" key={item.id} className={category === item.id ? 'active' : ''} onClick={() => setCategory(item.id)}>{item.name}</button>)}
        </div>
      </div>
      {market && visibleItems.length === 0 && <p className="plugin-note">没有匹配的插件，换个关键词或分类试试。</p>}
      {!market && !error && <p className="plugin-note">正在读取插件市场…</p>}
      <div className="plugin-market-grid">{visibleItems.map(item => {
        const installedId = item.installedId;
        const installed = snapshot?.plugins.find(plugin => plugin.id === installedId);
        return <article className="plugin-market-card" key={item.id}>
          <div className="plugin-market-card-head"><strong>{item.name}</strong><span className="badge-soft">{categoryName(item.category)}</span></div>
          <p>{item.description}</p>
          <div className="plugin-tags">{item.tags.map(tag => <span className="plugin-tag" key={tag}>{tag}</span>)}</div>
          <div className="plugin-market-card-foot">{installedId
            ? <><span className="plugin-installed">已安装{installed && !installed.enabled ? ' · 已停用' : ''}</span><button type="button" className="btn-outline" disabled={busy} onClick={() => act(() => studioApi.removePlugin(installedId))}>卸载</button></>
            : <button type="button" className="btn-primary" disabled={busy || !factoryEnabled} onClick={() => act(() => studioApi.installMarketPlugin(item.id))}>{busy ? '处理中…' : '安装'}</button>}
          </div>
        </article>;
      })}</div>
      {!factoryEnabled && snapshot && <p className="plugin-note">安装市场插件需要先在下方启用「插件工厂」。</p>}
    </div>
    {creating && <form className="plugin-create-form" onSubmit={event => {
      event.preventDefault();
      if (busy) return;
      const preset = snapshot?.templates.find(item => item.id === template);
      setBusy(true); setError('');
      void studioApi.createPlugin({ id: `custom_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`, name: name.trim() || preset?.name || '自建插件', description: description.trim() || preset?.description || '自建工具', template,
        ...(template === 'workspace_search' || template === 'project_check' ? { path: path.trim() || '.' } : {}),
        ...(template === 'workspace_search' ? { pattern } : {}), ...(template === 'project_check' ? { script } : {}),
      }).then(value => { setSnapshot(value); setCreating(false); setName(''); setDescription(''); })
        .catch(error => setError(error instanceof Error ? error.message : '插件生成失败')).finally(() => setBusy(false));
    }}>
      <label className="plugin-field"><span>能力模板</span><select className="input-box" value={template} onChange={event => setTemplate(event.target.value as PluginTemplate)}>{snapshot?.templates.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label className="plugin-field"><span>插件名称</span><input className="input-box" maxLength={60} value={name} onChange={event => setName(event.target.value)} placeholder={snapshot?.templates.find(item => item.id === template)?.name} /></label>
      <label className="plugin-field plugin-wide"><span>用途</span><input className="input-box" maxLength={400} value={description} onChange={event => setDescription(event.target.value)} placeholder={snapshot?.templates.find(item => item.id === template)?.description} /></label>
      {(template === 'workspace_search' || template === 'project_check') && <label className="plugin-field"><span>项目内的目录</span><input className="input-box" maxLength={300} value={path} onChange={event => setPath(event.target.value)} placeholder="例如 docs；留空使用当前项目" /></label>}
      {template === 'workspace_search' && <label className="plugin-field"><span>文件范围</span><input className="input-box" required maxLength={300} value={pattern} onChange={event => setPattern(event.target.value)} placeholder="例如 **/*.md" /></label>}
      {template === 'project_check' && <label className="plugin-field"><span>项目已有的检查脚本</span><input className="input-box" required maxLength={80} value={script} onChange={event => setScript(event.target.value)} placeholder="例如 test:workbench" /></label>}
      <div className="plugin-actions plugin-wide"><button className="btn-primary" type="submit" disabled={busy || !factoryEnabled}>{busy ? '正在生成…' : '生成并启用'}</button><span className="plugin-note">保存后即可在会话中调用，预设跟随当前项目执行。</span></div>
    </form>}
    <h4 className="plugin-section-title">已安装与内置插件</h4>
    <div className="plugin-list">{snapshot?.plugins.map(plugin => <div className="plugin-row" key={plugin.id}>
      <div className="plugin-row-copy"><strong>{plugin.name}<span className="badge-soft">{plugin.builtIn ? '内置' : plugin.source ? '市场' : '自建'}</span></strong><p>{plugin.description}</p><small className={!plugin.available ? 'plugin-error' : 'plugin-note'}>{!plugin.available ? plugin.reason : plugin.enabled ? '已启用 · 调用时检查项目和运行条件' : '已停用'}</small><details><summary>可调用工具</summary><code>{plugin.tools.join(' · ')}</code></details></div>
      <div className="plugin-actions"><label className="plugin-toggle"><input type="checkbox" checked={plugin.enabled} disabled={busy} onChange={event => act(() => studioApi.setPluginEnabled(plugin.id, event.target.checked))} aria-label={`启用${plugin.name}`} /><span>{plugin.enabled ? '已启用' : '已停用'}</span></label>{!plugin.builtIn && <button type="button" className="btn-outline" disabled={busy} onClick={() => exportPlugin(plugin.id)}>导出</button>}{!plugin.builtIn && <button type="button" className="btn-outline" disabled={busy} onClick={() => act(() => studioApi.removePlugin(plugin.id))}>删除</button>}</div>
    </div>)}</div>
  </div>;
}
