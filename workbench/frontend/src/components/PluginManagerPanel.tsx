import { useEffect, useState } from 'react';
import { studioApi } from '../api';
import type { PluginSnapshot, PluginTemplate } from '../../../shared/plugins';
import '../styles/plugins.css';

export function PluginManagerPanel() {
  const [snapshot, setSnapshot] = useState<PluginSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [template, setTemplate] = useState<PluginTemplate>('workspace_search');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [path, setPath] = useState('');
  const [pattern, setPattern] = useState('**/*.md');
  const [script, setScript] = useState('test');
  const load = () => { setError(''); setBusy(true); void studioApi.plugins().then(setSnapshot).catch(error => setError(error instanceof Error ? error.message : '插件状态读取失败')).finally(() => setBusy(false)); };
  useEffect(() => { let alive = true; void studioApi.plugins().then(value => { if (alive) setSnapshot(value); }).catch(error => { if (alive) setError(error instanceof Error ? error.message : '插件状态读取失败'); }); return () => { alive = false; }; }, []);
  const act = (action: () => Promise<PluginSnapshot>) => {
    setBusy(true); setError('');
    void action().then(setSnapshot).catch(error => setError(error instanceof Error ? error.message : '插件操作失败')).finally(() => setBusy(false));
  };
  const factoryEnabled = snapshot?.plugins.some(plugin => plugin.id === 'factory' && plugin.enabled);
  return <div className="card-panel plugin-manager">
    <div className="plugin-heading"><div><h3>插件工厂</h3><p className="plugin-note">管理内置能力，按模板生成可直接调用的新插件。{snapshot && ` 已启用 ${snapshot.plugins.filter(plugin => plugin.enabled && plugin.available).length} / ${snapshot.plugins.length} 个。`}</p></div><div className="plugin-actions"><button type="button" className="btn-outline" disabled={busy} onClick={load}>刷新</button><button type="button" className="btn-primary" disabled={busy || !factoryEnabled} onClick={() => setCreating(value => !value)}>{creating ? '收起表单' : '生成插件'}</button></div></div>
    {error && <p role="alert" className="plugin-error">{error}</p>}
    {!snapshot && !error && <p className="plugin-note">正在读取插件状态…</p>}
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
    <div className="plugin-list">{snapshot?.plugins.map(plugin => <div className="plugin-row" key={plugin.id}>
      <div className="plugin-row-copy"><strong>{plugin.name}<span className="badge-soft">{plugin.builtIn ? '内置' : '自建'}</span></strong><p>{plugin.description}</p><small className={!plugin.available ? 'plugin-error' : 'plugin-note'}>{!plugin.available ? plugin.reason : plugin.enabled ? '已启用 · 调用时检查项目和运行条件' : '已停用'}</small><details><summary>可调用工具</summary><code>{plugin.tools.join(' · ')}</code></details></div>
      <div className="plugin-actions"><label className="plugin-toggle"><input type="checkbox" checked={plugin.enabled} disabled={busy} onChange={event => act(() => studioApi.setPluginEnabled(plugin.id, event.target.checked))} aria-label={`启用${plugin.name}`} /><span>{plugin.enabled ? '已启用' : '已停用'}</span></label>{!plugin.builtIn && <button type="button" className="btn-outline" disabled={busy} onClick={() => act(() => studioApi.removePlugin(plugin.id))}>删除</button>}</div>
    </div>)}</div>
  </div>;
}
