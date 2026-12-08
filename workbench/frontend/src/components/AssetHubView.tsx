import { useEffect, useState } from 'react';
import type {
  AgentCategory,
  AgentHireCheckResult,
  AgentManifest,
  DirectorProject,
  DirectorProjectLifecycle,
  LocalRepoHealth,
  ResourceAsset,
  ResourceKind,
  SkillCatalogItem,
} from '../../../shared/director';
import { studioApi } from '../api';

type AssetTab = 'talent' | 'resources' | 'repos';

const REPO_LIFECYCLE_LABELS: Record<DirectorProjectLifecycle, string> = {
  active: '进行中',
  delivered: '已交付',
  archived: '已归档',
};

const CATEGORY_LABELS: Record<AgentCategory, string> = {
  meta: '0 号员工（元岗位）',
  lead: '项目主协调',
  design: '策划 / 设计（只读代码）',
  engineering: '研发工程（隔离分支写代码）',
  qa: '独立验收（只读严控）',
  research: '方案调研（只读联网）',
  ops: '构建与发布',
};

export function AssetHubView({
  onOpenProjectWorkspace,
}: {
  onOpenProjectWorkspace?: (cwd: string, name: string) => void;
}) {
  const [tab, setTab] = useState<AssetTab>('talent');
  const [agentFilter, setAgentFilter] = useState<'all' | 'engineering' | 'design' | 'qa' | 'ops_research'>('all');
  const [repoFilter, setRepoFilter] = useState<'all' | 'active' | 'delivered' | 'archived' | 'unregistered'>('all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [agents, setAgents] = useState<AgentManifest[]>([]);
  const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
  const [resources, setResources] = useState<ResourceAsset[]>([]);
  const [repos, setRepos] = useState<LocalRepoHealth[]>([]);
  const [projects, setProjects] = useState<DirectorProject[]>([]);

  // 0 号员工招聘表单
  const [newName, setNewName] = useState('');
  const [newCat, setNewCat] = useState<AgentCategory>('design');
  const [newSummary, setNewSummary] = useState('');
  const [newCaps, setNewCaps] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [hireCheck, setHireCheck] = useState<AgentHireCheckResult | null>(null);

  // 0 号员工自建纯文本 Skill 表单
  const [skillSlug, setSkillSlug] = useState('');
  const [skillName, setSkillName] = useState('');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillBody, setSkillBody] = useState('');

  // 岗前试聊与升级
  const [trialAgentId, setTrialAgentId] = useState('');
  const [trialPrompt, setTrialPrompt] = useState('');
  const [trialReply, setTrialReply] = useState<string | null>(null);
  const [upgradeFeedback, setUpgradeFeedback] = useState('');

  // 资源中心表单
  const [resTitle, setResTitle] = useState('');
  const [resKind, setResKind] = useState<ResourceKind>('doc');
  const [resLicense, setResLicense] = useState('CC-BY-4.0 / 内部可复用');
  const [resContent, setResContent] = useState('');
  const [editingAssetId, setEditingAssetId] = useState<string>('');
  const [changeNote, setChangeNote] = useState('');
  const [diffSummary, setDiffSummary] = useState<string | null>(null);
  const [claimProjectId, setClaimProjectId] = useState('');

  const loadAll = async () => {
    try {
      const [agentList, skillList, resList, projList] = await Promise.all([
        studioApi.directorAgents(),
        studioApi.directorSkills(),
        studioApi.directorResources(),
        studioApi.directorProjects(),
      ]);
      setAgents(agentList);
      setSkills(skillList);
      setResources(resList);
      setProjects(projList);
      if (!trialAgentId && agentList[0]) setTrialAgentId(agentList[0].id);
      if (!claimProjectId && projList[0]) setClaimProjectId(projList[0].id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载资产与岗位目录失败');
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleScanRepos = async () => {
    setBusy(true);
    setError(null);
    try {
      const list = await studioApi.scanDirectorRepos();
      setRepos(list);
      setNotice(`已扫描工作根目录，共发现 ${String(list.length)} 个工程目录。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '扫描本地仓库失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCheckHire = async () => {
    if (!newName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const check = await studioApi.checkDirectorHire({
        name: newName.trim(),
        category: newCat,
        summary: newSummary.trim() || newName.trim(),
        desiredCapabilities: newCaps.split(',').map(s => s.trim()).filter(Boolean),
      });
      setHireCheck(check);
      setSelectedSkills(check.matchedLocalSkills.map(s => s.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : '查重校验失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAgent = async () => {
    if (!newName.trim() || !newPrompt.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const created = await studioApi.hireDirectorAgent({
        name: newName.trim(),
        category: newCat,
        summary: newSummary.trim() || newName.trim(),
        systemPrompt: newPrompt.trim(),
        skills: selectedSkills,
        requiredCapabilities: newCaps.split(',').map(s => s.trim()).filter(Boolean),
        requestedCap: { canWriteCode: true, canRunGit: true, canRunShell: true },
      });
      setNotice(`岗位「${created.name}」已入驻人才市场（已按类别代码级封顶权限）。`);
      setNewName('');
      setNewSummary('');
      setNewCaps('');
      setNewPrompt('');
      setHireCheck(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '建岗失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAuthorSkill = async () => {
    if (!skillSlug.trim() || !skillName.trim() || !skillBody.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const item = await studioApi.authorDirectorSkill({
        slug: skillSlug.trim(),
        name: skillName.trim(),
        description: skillDesc.trim() || skillName.trim(),
        instructions: skillBody.trim(),
      });
      setNotice(`纯文本规范 Skill「${item.name}」已自建完成并通过安全检查。`);
      setSkillSlug('');
      setSkillName('');
      setSkillDesc('');
      setSkillBody('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '自建 Skill 失败');
    } finally {
      setBusy(false);
    }
  };

  const handleTrialChat = async () => {
    if (!trialAgentId || !trialPrompt.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const target = agents.find(a => a.id === trialAgentId);
      const defaults: Record<string, string> = {};
      for (const item of target?.contextContract ?? []) {
        if (item.required) defaults[item.key] = '试聊演练上下文';
      }
      const res = await studioApi.trialDirectorAgent(trialAgentId, trialPrompt.trim(), defaults);
      setTrialReply(res.reply);
    } catch (err) {
      setError(err instanceof Error ? err.message : '岗前试聊失败');
    } finally {
      setBusy(false);
    }
  };

  const handleUpgradeAgent = async () => {
    if (!trialAgentId || !upgradeFeedback.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await studioApi.upgradeDirectorAgent(trialAgentId, upgradeFeedback.trim());
      setNotice(`已将「${updated.name}」升级至 v${updated.version}。`);
      setUpgradeFeedback('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '岗位升级失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveResource = async () => {
    if (!resContent.trim() || (!editingAssetId && !resTitle.trim())) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await studioApi.saveDirectorResource({
        ...(editingAssetId ? { assetId: editingAssetId } : {}),
        kind: resKind,
        title: resTitle.trim() || undefined,
        license: resLicense.trim(),
        changeNote: changeNote.trim() || undefined,
        content: resContent,
      });
      setNotice(`资源「${saved.title}」已保存为 ${saved.currentVersion}。`);
      setResContent('');
      setChangeNote('');
      setEditingAssetId('');
      setResTitle('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存资源版本失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDiffLatest = async (asset: ResourceAsset) => {
    if (asset.revisions.length < 2) return;
    setBusy(true);
    setError(null);
    try {
      const fromVer = asset.revisions[asset.revisions.length - 2]!.version;
      const toVer = asset.revisions[asset.revisions.length - 1]!.version;
      const diff = await studioApi.diffDirectorResource(asset.id, fromVer, toVer);
      setDiffSummary(`${diff.plainSummary}\n+ ${diff.addedLines.join(' | ') || '无新增'}\n- ${diff.removedLines.join(' | ') || '无删除'}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '版本对比失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRollbackResource = async (assetId: string, version: string) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await studioApi.rollbackDirectorResource(assetId, version);
      setNotice(`已将「${updated.title}」基于 ${version} 回退生成新版本 ${updated.currentVersion}。`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '回退版本失败');
    } finally {
      setBusy(false);
    }
  };

  const handleClaimResource = async (assetId: string) => {
    if (!claimProjectId) {
      setError('请先选择一个已开启流程指挥的项目');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const copy = await studioApi.claimDirectorResource(claimProjectId, assetId);
      setNotice(`已实体复制「${copy.sourceName} ${copy.sourceVersion}」到项目目录（SHA-256: ${copy.sourceSha256.slice(0, 10)}）。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '领用资源失败');
    } finally {
      setBusy(false);
    }
  };

  const handleInitRepo = async (dirPath: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await studioApi.initDirectorRepoGit(dirPath);
      setNotice(`已初始化 Git 仓库（分支 ${res.branch}，基线 ${res.initialCommitSha.slice(0, 8)}）。`);
      await handleScanRepos();
    } catch (err) {
      setError(err instanceof Error ? err.message : '初始化 Git 失败');
    } finally {
      setBusy(false);
    }
  };

  const handleOnboardRepo = async (repo: LocalRepoHealth) => {
    setBusy(true);
    setError(null);
    try {
      const res = await studioApi.onboardExistingDirectorProject({
        name: repo.name,
        cwd: repo.path,
      });
      setNotice(
        `已接手既有项目「${repo.name}」（${res.engine}），自动写入 ${String(res.memoriesCreated)} 条现状记忆并创建只读摸底 Flow。`,
      );
      await Promise.all([loadAll(), handleScanRepos()]);
      if (onOpenProjectWorkspace) {
        onOpenProjectWorkspace(repo.path, repo.name);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '接手老项目失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`asset-hub-shell${tab === 'talent' || tab === 'resources' ? ' asset-hub-split' : ''}`}>
      <div className="asset-hub-header">
        <div>
          <h2>资产、人才市场与仓库体检</h2>
          <p>通用岗位档案与项目资料严格分层：岗位复用能力而不混入业务隐私，资源领用按实体副本追溯。</p>
        </div>
        <div className="director-segmented">
          <button type="button" className={`director-seg-btn${tab === 'talent' ? ' active' : ''}`} onClick={() => setTab('talent')}>
            人才市场与 0 号员工 ({agents.length})
          </button>
          <button type="button" className={`director-seg-btn${tab === 'resources' ? ' active' : ''}`} onClick={() => setTab('resources')}>
            资源中心 ({resources.length})
          </button>
          <button
            type="button"
            className={`director-seg-btn${tab === 'repos' ? ' active' : ''}`}
            onClick={() => {
              setTab('repos');
              if (repos.length === 0) void handleScanRepos();
            }}
          >
            本地仓库体检
          </button>
        </div>
      </div>

      {error && <div className="director-error"><span>{error}</span><button type="button" className="director-btn-ghost" onClick={() => setError(null)}>关闭</button></div>}
      {notice && <div className="director-banner-ok">{notice}</div>}

      {tab === 'talent' && (
        <div className="asset-hub-grid">
          <section className="director-panel">
            <div className="director-panel-head">
              <h3>人才市场在编岗位（含代码级权限封顶）</h3>
              <span className="director-count-pill">本机 Skill 库：{skills.length}</span>
            </div>
            <div className="director-flow-tabs" style={{ marginBottom: 4 }}>
              {[
                { key: 'all', label: `全部 (${agents.length})` },
                { key: 'engineering', label: '研发与测试开发' },
                { key: 'design', label: '策划、设计与文档' },
                { key: 'qa', label: '只读验收' },
                { key: 'ops_research', label: '调研、运维与协调' },
              ].map(item => (
                <button
                  key={item.key}
                  type="button"
                  className={`director-flow-tab${agentFilter === item.key ? ' active' : ''}`}
                  onClick={() => setAgentFilter(item.key as typeof agentFilter)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <div className="asset-card-list">
              {agents
                .filter(agent => {
                  if (agentFilter === 'all') return true;
                  if (agentFilter === 'ops_research') return agent.category === 'ops' || agent.category === 'research' || agent.category === 'lead' || agent.category === 'meta';
                  return agent.category === agentFilter;
                })
                .map(agent => (
                <div key={agent.id} className="asset-card">
                  <div className="director-node-head">
                    <strong>{agent.name} <span className="mono">v{agent.version}</span></strong>
                    <span className="director-role-chip">{CATEGORY_LABELS[agent.category] ?? agent.category}</span>
                  </div>
                  <p className="director-node-desc">{agent.summary}</p>
                  <div className="director-model-strip">
                    <span className={`director-model-chip ${agent.permissionCap.canWriteCode ? 'ok' : 'off'}`}>
                      {agent.permissionCap.canWriteCode ? '可写代码(Worktree)' : '禁写代码'}
                    </span>
                    <span className={`director-model-chip ${agent.permissionCap.canRunGit ? 'ok' : 'off'}`}>
                      {agent.permissionCap.canRunGit ? '可操作 Git' : '禁 Git'}
                    </span>
                    <span className={`director-model-chip ${agent.permissionCap.canRunShell ? 'ok' : 'off'}`}>
                      {agent.permissionCap.canRunShell ? '可跑命令行' : '禁 Shell'}
                    </span>
                    {agent.skills.map(s => <span key={s} className="director-mem-tag">{s}</span>)}
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="director-panel">
            <div className="director-panel-head">
              <h3>0 号员工 · 查重建岗与岗前试聊</h3>
            </div>
            <div className="asset-panel-scroll">
            <div className="asset-form">
              <div className="director-mem-row">
                <input placeholder="岗位名称（如：数值策划）" value={newName} onChange={e => setNewName(e.target.value)} />
                <select value={newCat} onChange={e => setNewCat(e.target.value as AgentCategory)}>
                  <option value="design">策划 / 设计（只读代码）</option>
                  <option value="engineering">研发工程（隔离写代码）</option>
                  <option value="qa">独立验收（只读）</option>
                  <option value="research">方案调研（只读联网）</option>
                  <option value="ops">构建与发布</option>
                </select>
              </div>
              <input placeholder="一句话职责概述" value={newSummary} onChange={e => setNewSummary(e.target.value)} />
              <input placeholder="所需能力关键词（逗号分隔，如：unity, shader, math）" value={newCaps} onChange={e => setNewCaps(e.target.value)} />
              <textarea rows={2} placeholder="岗位工作准则（System Prompt）" value={newPrompt} onChange={e => setNewPrompt(e.target.value)} />
              <div className="director-gate-actions">
                <button type="button" className="director-btn-ghost" disabled={busy || !newName.trim()} onClick={() => void handleCheckHire()}>
                  1. 市场查重与本机 Skill 匹配
                </button>
                <button type="button" className="director-btn-primary" disabled={busy || !newName.trim() || !newPrompt.trim()} onClick={() => void handleCreateAgent()}>
                  2. 代码级封顶建岗
                </button>
              </div>

              {hireCheck && (
                <div className="director-rollback-preview">
                  <strong>查重与能力体检结果：</strong>
                  <div>重复岗位候选：{hireCheck.duplicateCandidates.length === 0 ? '无重复，可直接建岗' : hireCheck.duplicateCandidates.map(d => `${d.agent.name}(${Math.round(d.similarity * 100)}%)`).join('、')}</div>
                  <div>已匹配本机 Skills：{hireCheck.matchedLocalSkills.map(s => s.id).join(', ') || '无'}</div>
                  <div>缺失能力：{hireCheck.missingCapabilities.join(', ') || '全部齐备'}</div>
                </div>
              )}
            </div>

            <hr className="asset-divider" />
            <h4>缺 Skill 第 3 步：0 号员工自建纯文本规范（严禁脚本）</h4>
            <div className="asset-form">
              <div className="director-mem-row">
                <input placeholder="slug（如 unity-economy）" value={skillSlug} onChange={e => setSkillSlug(e.target.value)} />
                <input placeholder="显示名称" value={skillName} onChange={e => setSkillName(e.target.value)} />
              </div>
              <input placeholder="简短用途说明" value={skillDesc} onChange={e => setSkillDesc(e.target.value)} />
              <textarea rows={2} placeholder="纯文本规范正文（包含代码块脚本或高危指令将被网关拦截）" value={skillBody} onChange={e => setSkillBody(e.target.value)} />
              <button type="button" className="director-btn-ghost" disabled={busy || !skillSlug.trim() || !skillBody.trim()} onClick={() => void handleAuthorSkill()}>
                生成纯文本 SKILL.md
              </button>
            </div>

            <hr className="asset-divider" />
            <h4>岗前试聊与验收经验升级</h4>
            <div className="asset-form">
              <div className="director-mem-row">
                <select value={trialAgentId} onChange={e => setTrialAgentId(e.target.value)}>
                  {agents.map(a => <option key={a.id} value={a.id}>{a.name} (v{a.version})</option>)}
                </select>
                <input placeholder="输入试聊场景问题" value={trialPrompt} onChange={e => setTrialPrompt(e.target.value)} />
                <button type="button" className="director-btn-ghost" disabled={busy || !trialPrompt.trim()} onClick={() => void handleTrialChat()}>试聊</button>
              </div>
              {trialReply && <pre className="director-gate-diff">{trialReply}</pre>}
              <div className="director-mem-row">
                <input placeholder="输入打回教训以升级岗位（如：输出前必须附边界测试用例）" value={upgradeFeedback} onChange={e => setUpgradeFeedback(e.target.value)} />
                <button type="button" className="director-btn-primary" disabled={busy || !upgradeFeedback.trim()} onClick={() => void handleUpgradeAgent()}>升级版本</button>
              </div>
            </div>
            </div>
          </section>
        </div>
      )}

      {tab === 'resources' && (
        <div className="asset-hub-grid">
          <section className="director-panel">
            <div className="director-panel-head">
              <h3>版本化资源中心（v1 / v2 / v3 · 实体领用追溯）</h3>
              <select value={claimProjectId} onChange={e => setClaimProjectId(e.target.value)}>
                <option value="">选择领用目标项目…</option>
                {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>

            {diffSummary && <pre className="director-gate-diff">{diffSummary}</pre>}

            <div className="asset-card-list">
              {resources.length === 0 ? (
                <div className="director-empty-hint">暂无资源资产，可在右侧新建模板、策划文档或提示词规范。</div>
              ) : (
                resources.map(asset => (
                  <div key={asset.id} className="asset-card">
                    <div className="director-node-head">
                      <strong>{asset.title} <span className="director-mem-tag">{asset.currentVersion}</span></strong>
                      <span style={{ fontSize: 11, color: 'var(--muted)' }}>{asset.kind} · {asset.license}</span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                      历史版本：{asset.revisions.map(r => `${r.version}(${r.changeNote})`).join(' → ')}
                    </div>
                    <div className="director-gate-actions">
                      <button type="button" className="director-btn-ghost" onClick={() => { setEditingAssetId(asset.id); setResTitle(asset.title); setResKind(asset.kind); }}>
                        追加新版本
                      </button>
                      {asset.revisions.length >= 2 && (
                        <button type="button" className="director-btn-ghost" disabled={busy} onClick={() => void handleDiffLatest(asset)}>
                          对比最近两版
                        </button>
                      )}
                      {asset.revisions.length >= 2 && (
                        <button type="button" className="director-btn-ghost" disabled={busy} onClick={() => void handleRollbackResource(asset.id, asset.revisions[0]!.version)}>
                          回退至 {asset.revisions[0]!.version}
                        </button>
                      )}
                      <button type="button" className="director-btn-success" disabled={busy || !claimProjectId} onClick={() => void handleClaimResource(asset.id)}>
                        实体领用到项目
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="director-panel">
            <div className="director-panel-head">
              <h3>{editingAssetId ? `为「${resTitle}」提交新版本` : '新建可复用资源资产'}</h3>
              {editingAssetId && <button type="button" className="director-btn-ghost" onClick={() => { setEditingAssetId(''); setResTitle(''); }}>切换为新建</button>}
            </div>
            <div className="asset-panel-scroll">
            <div className="asset-form">
              <div className="director-mem-row">
                <select value={resKind} disabled={Boolean(editingAssetId)} onChange={e => setResKind(e.target.value as ResourceKind)}>
                  <option value="doc">设计 / 规范文档</option>
                  <option value="template">代码 / 配置模板</option>
                  <option value="prompt">提示词模板</option>
                  <option value="shader">Shader / 配方</option>
                </select>
                <input placeholder="资源名称" disabled={Boolean(editingAssetId)} value={resTitle} onChange={e => setResTitle(e.target.value)} />
              </div>
              <div className="director-mem-row">
                <input placeholder="许可证（如 MIT / CC-BY-4.0）" value={resLicense} onChange={e => setResLicense(e.target.value)} />
                <input placeholder="变更摘要（如：补充安全边界）" value={changeNote} onChange={e => setChangeNote(e.target.value)} />
              </div>
              <textarea rows={7} placeholder="输入版本正文内容..." value={resContent} onChange={e => setResContent(e.target.value)} />
              <button type="button" className="director-btn-primary" disabled={busy || !resContent.trim()} onClick={() => void handleSaveResource()}>
                提交并生成 SHA-256 校验版本
              </button>
            </div>
            </div>
          </section>
        </div>
      )}

      {tab === 'repos' && (
        <section className="director-panel">
          <div className="director-panel-head">
            <h3>本地工程目录体检（引擎识别 · Git基线 · 测试健康灯）</h3>
            <button type="button" className="director-btn-primary" disabled={busy} onClick={() => void handleScanRepos()}>
              重新扫描目录
            </button>
          </div>
          <div className="director-flow-tabs" style={{ marginBottom: 10 }}>
            {[
              { key: 'all', label: '全部项目' },
              { key: 'active', label: '进行中' },
              { key: 'delivered', label: '已交付' },
              { key: 'archived', label: '已归档' },
              { key: 'unregistered', label: '未接入指挥台' },
            ].map(item => (
              <button
                key={item.key}
                type="button"
                className={`director-flow-tab${repoFilter === item.key ? ' active' : ''}`}
                onClick={() => setRepoFilter(item.key as typeof repoFilter)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="asset-card-list">
            {repos
              .filter(repo => {
                if (repoFilter === 'all') return true;
                if (repoFilter === 'unregistered') return !repo.registeredProjectId;
                return (repo.lifecycleStatus ?? 'active') === repoFilter && Boolean(repo.registeredProjectId);
              })
              .map(repo => (
              <div key={repo.path} className="asset-card">
                <div className="director-node-head">
                  <strong>
                    <span className={`repo-dot ${repo.health}`} /> {repo.name}
                    <span className="director-mem-tag">{repo.engine}</span>
                    {repo.branch && <span className="director-role-chip">{repo.branch}</span>}
                    {repo.registeredProjectId ? (
                      <span className={`director-lifecycle-badge ${repo.lifecycleStatus ?? 'active'}`}>
                        {REPO_LIFECYCLE_LABELS[repo.lifecycleStatus ?? 'active']}
                      </span>
                    ) : (
                      <span className="director-mem-tag">未接入</span>
                    )}
                  </strong>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>{repo.summary}</span>
                </div>
                <div className="director-node-foot">
                  <span className="mono">{repo.path}</span>
                  <div className="director-gate-actions">
                    {!repo.isGitRepo && (
                      <button type="button" className="director-btn-primary" disabled={busy} onClick={() => void handleInitRepo(repo.path)}>
                        一键初始化 Git
                      </button>
                    )}
                    {!repo.registeredProjectId && (
                      <button type="button" className="director-btn-primary" disabled={busy} onClick={() => void handleOnboardRepo(repo)}>
                        接手老项目（摸底导入）
                      </button>
                    )}
                    {onOpenProjectWorkspace && (
                      <button type="button" className="director-btn-ghost" onClick={() => onOpenProjectWorkspace(repo.path, repo.name)}>
                        打开工作区
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
