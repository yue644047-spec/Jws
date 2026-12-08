import type { ReactNode } from 'react';

export type NavView = 'projects' | 'workspace' | 'assets' | 'voice' | 'matters' | 'work' | 'inbox' | 'knowledge' | 'vault' | 'crypto' | 'brain' | 'mobile' | 'settings';
type IconName = NavView | 'menu' | 'close' | 'more' | 'panel' | 'sun' | 'moon'
  | 'globe' | 'refresh' | 'external' | 'pin' | 'arrow-right' | 'broadcast'
  | 'chevron-down' | 'chevron-left' | 'chevron-right' | 'code' | 'quote';

const ICONS: Record<IconName, ReactNode> = {
  projects: <><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3Z" /><path d="M7 12h4M7 16h9" /></>,
  workspace: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M8 9h8M8 13h5" /></>,
  assets: <><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="13" y="3" width="8" height="8" rx="1.5" /><rect x="3" y="13" width="8" height="8" rx="1.5" /><path d="M13 17h8M17 13v8" /></>,
  voice: <><rect x="9" y="2" width="6" height="11" rx="3" /><path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8" /></>,
  matters: <><path d="m9 11 3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></>,
  work: <><circle cx="12" cy="5" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M12 7.5v4l-5 4.5M12 11.5l5 4.5" /></>,
  inbox: <><path d="m4 4-2 10v6h20v-6L20 4Z" /><path d="M2 14h6l2 3h4l2-3h6M8 8h8" /></>,
  knowledge: <><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="6" r="2.5" /><circle cx="12" cy="18" r="2.5" /><path d="M8.5 6h7M7.3 8.2l3.5 7.6M16.7 8.2l-3.5 7.6" /></>,
  vault: <><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5ZM8 7h8M8 11h6" /></>,
  crypto: <><path d="m3 17 6-6 4 4 8-8M17 7h4v4" /></>,
  brain: <><path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1M5.6 18.4l2.1-2.1m8.6-8.6 2.1-2.1" /><circle cx="12" cy="12" r="5" /></>,
  mobile: <><rect x="6" y="2" width="12" height="20" rx="2.5" /><path d="M10 18h4" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="m9 3-1 3-3 1-2 3 2 2-1 3 3 2 2 4h4l2-3 3-1 3-3-2-2 1-3-3-2-2-3Z" /></>,
  menu: <><path d="M4 6h16M4 12h16M4 18h16" /></>,
  close: <><path d="m6 6 12 12M6 18 18 6" /></>,
  more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
  panel: <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="M15 4v16" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></>,
  moon: <><path d="M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.4 3.8 5.4 3.8 9S14.5 18.6 12 21M12 3C9.5 5.4 8.2 8.4 8.2 12s1.3 6.6 3.8 9" /></>,
  refresh: <><path d="M20 11a8 8 0 1 0-2.3 6.7" /><path d="M20 4v7h-7" /></>,
  external: <><path d="M14 4h6v6" /><path d="M20 4 10 14" /><path d="M18 14v5a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V7.5A1.5 1.5 0 0 1 5 6h5" /></>,
  pin: <><path d="m14 4 6 6-2 1.5-3.5 3.5-.5 3-2.5 2.5-4-4-3.5 1-1-1L14 4Z" /><path d="m6 18-2.5 2.5" /></>,
  'arrow-right': <><path d="M4 12h15" /><path d="m13 6 6 6-6 6" /></>,
  broadcast: <><circle cx="12" cy="12" r="2" /><path d="M7.8 8A6 6 0 0 0 6 12c0 1.6.6 3 1.8 4M16.2 8A6 6 0 0 1 18 12c0 1.6-.6 3-1.8 4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14" /></>,
  'chevron-down': <><path d="m6 9 6 6 6-6" /></>,
  'chevron-left': <><path d="m15 6-6 6 6 6" /></>,
  'chevron-right': <><path d="m9 6 6 6-6 6" /></>,
  code: <><path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14" /></>,
  quote: <><path d="M9 7H5.5A2.5 2.5 0 0 0 3 9.5V13h5V9.5M9 7v9M18.5 7H15a2.5 2.5 0 0 0-2.5 2.5V13h5V9.5M18.5 7v9" /></>,
};

export function WorkbenchIcon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ICONS[name]}</svg>;
}

export const VIEW_LABELS: Record<NavView, string> = {
  projects: '项目管理',
  workspace: '工作区', assets: '资产与岗位', voice: '语音与直播', matters: '事项', work: '协作', inbox: '收集箱', knowledge: '知识大脑',
  vault: '资料库', crypto: '币圈研究', brain: '迭代中心', mobile: '手机连接', settings: '设置',
};

const GROUPS: { label: string; views: NavView[] }[] = [
  { label: '推进', views: ['workspace', 'projects', 'assets', 'work', 'matters'] },
  { label: '素材', views: ['inbox', 'vault', 'knowledge'] },
  { label: '研究', views: ['crypto'] },
  { label: '系统', views: ['voice', 'mobile', 'brain', 'settings'] },
];

export function AppNavigation({ view, onChange, liveBroadcast, openMatters, unreadCrypto, vaultTotal, collapsed = false, onToggleCollapse }: {
  view: NavView; onChange: (view: NavView) => void; liveBroadcast: boolean;
  openMatters: number; unreadCrypto: number; vaultTotal: number;
  /** 收起后收窄成纯图标条：文字隐去、图标居中、计数变角标；仍可点击与键盘聚焦。 */
  collapsed?: boolean; onToggleCollapse?: () => void;
}) {
  const counts: Partial<Record<NavView, number>> = { matters: openMatters, crypto: unreadCrypto, vault: vaultTotal };
  return (
    <nav id="app-navigation" className={`app-navigation${collapsed ? ' collapsed' : ''}`} aria-label="主功能导航">
      <div className="app-nav-groups">
        {GROUPS.map(group => {
          const views = liveBroadcast ? group.views.filter(id => ['workspace', 'brain', 'settings'].includes(id)) : group.views;
          if (!views.length) return null;
          return <div className="app-nav-group" key={group.label}>
            <div className="app-nav-heading">{group.label}</div>
            {views.map(id => <button key={id} type="button" className={`app-nav-item${view === id ? ' active' : ''}`} aria-current={view === id ? 'page' : undefined} onClick={() => onChange(id)} title={VIEW_LABELS[id]}>
              <WorkbenchIcon name={id} /><span className="app-nav-label">{VIEW_LABELS[id]}</span>
              {(counts[id] ?? 0) > 0 && <span className="app-nav-count" aria-label={id === 'crypto' ? `${counts[id]} 条未读预警` : `${counts[id]} 条`}>{counts[id]! > 99 ? '99+' : counts[id]}</span>}
            </button>)}
          </div>;
        })}
      </div>
      <div className="app-nav-footer">
        <span className="tb-logo-dot">J</span>
        <span className="app-nav-footer-text">个人工作台</span>
        {onToggleCollapse && (
          <button type="button" className="app-nav-collapse" onClick={onToggleCollapse} title={collapsed ? '展开为完整导航栏（Ctrl+Shift+B）' : '收起为图标条（Ctrl+Shift+B）'} aria-label={collapsed ? '展开为完整导航栏' : '收起为图标条'} aria-expanded={!collapsed} aria-controls="app-navigation">
            <WorkbenchIcon name={collapsed ? 'chevron-right' : 'chevron-left'} size={15} />
          </button>
        )}
      </div>
    </nav>
  );
}
