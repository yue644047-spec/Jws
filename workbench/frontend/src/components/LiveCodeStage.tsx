import { useEffect, useMemo, useRef, useState } from 'react';
import { studioApi } from '../api';
import type { DiffFile, WorkspaceFileLiveEvent } from '../types';

/**
 * 直播台的「代码改动舞台」：直播画面里必须能看清代码到底改了哪几行。
 * 数据来源是真实的工作区 Git Diff（线程级带基线），不做过任何演示性伪造：
 * 观众看到的就是此刻磁盘上的改动。
 */
interface Props {
  cwd: string;
  threadId: string | null;
  /** 工作区实时写入事件（SSE workspace_file）。 */
  liveFileEvent: WorkspaceFileLiveEvent | null;
  /** 同 cwd 的近期落盘事件，用于让主播/观众手动切换文件。 */
  liveFeed: WorkspaceFileLiveEvent[];
  /** 打开完整 Diff（跳转到「代码」页签逐行核查）。 */
  onOpenFullDiff?: (path: string) => void;
  /** 回退文件：中途进入直播时还没有落盘事件，也要能立刻看到已有的改动。 */
  fallbackPath?: string | null;
}

const MEDIA_RE = /\.(?:png|jpe?g|webp|gif|ico|pdf|zip|woff2?|ttf|mp4|mp3)$/iu;
const MAX_LINES = 400;

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

function statusLabel(status: DiffFile['status']): string {
  if (status === 'added' || status === 'untracked') return '新增文件';
  if (status === 'deleted') return '删除文件';
  if (status === 'renamed') return '重命名';
  return '修改文件';
}

export function LiveCodeStage({ cwd, threadId, liveFileEvent, liveFeed, onOpenFullDiff, fallbackPath = null }: Props) {
  const [follow, setFollow] = useState(true);
  // null 表示「还没手动挑文件」，此时跟随最新落盘事件。
  const [pinnedPath, setPinnedPath] = useState<string | null>(null);
  const [file, setFile] = useState<DiffFile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changedAt, setChangedAt] = useState<number | null>(null);
  const seq = useRef(0);

  const latestEvent = useMemo(
    () => (liveFileEvent && liveFileEvent.cwd.toLowerCase() === cwd.toLowerCase() ? liveFileEvent : null),
    [liveFileEvent, cwd],
  );

  const targetPath = pinnedPath ?? latestEvent?.path ?? fallbackPath ?? null;

  const recentPaths = useMemo(() => {
    const seen = new Set<string>();
    const out: { path: string; at: number }[] = [];
    for (const ev of liveFeed) {
      if (ev.cwd.toLowerCase() !== cwd.toLowerCase()) continue;
      if (MEDIA_RE.test(ev.path) || seen.has(ev.path)) continue;
      seen.add(ev.path);
      out.push({ path: ev.path, at: ev.at });
      if (out.length >= 6) break;
    }
    return out;
  }, [liveFeed, cwd]);

  useEffect(() => {
    if (!targetPath) {
      setFile(null);
      setError(null);
      return;
    }
    const current = ++seq.current;
    const req = threadId
      ? studioApi.getThreadDiff(threadId, { path: targetPath })
      : studioApi.getDiff(cwd, { path: targetPath });
    setLoading(true);
    setError(null);
    void req
      .then(res => {
        if (current !== seq.current) return;
        const found = res.files.find(f => f.path === targetPath) ?? null;
        setFile(found);
        if (!found) setError('这个文件当前没有可展示的 Diff（可能已提交、被还原，或不是 Git 仓库）。');
      })
      .catch((err: unknown) => {
        if (current !== seq.current) return;
        setFile(null);
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (current !== seq.current) return;
        setLoading(false);
      });
  }, [cwd, threadId, targetPath, changedAt]);

  // 跟随模式下，新的一次落盘事件刷新同一个文件时也要重新拉取 Diff。
  useEffect(() => {
    if (!follow || pinnedPath || !latestEvent) return;
    setChangedAt(latestEvent.at);
  }, [follow, pinnedPath, latestEvent?.at]);

  const rendered = file ? file.lines.slice(0, MAX_LINES) : [];
  const dir = targetPath && targetPath.includes('/') ? targetPath.slice(0, targetPath.lastIndexOf('/') + 1) : '';
  const name = targetPath ? targetPath.slice(dir.length) : '';

  return (
    <section className="live-code-stage" aria-label="代码改动实时舞台">
      <header className="live-code-head">
        <span className="live-code-eyebrow">正在改动</span>
        {targetPath ? (
          <div className="live-code-title">
            <span className="live-code-dir">{dir || '工作区根目录'}</span>
            <b className="live-code-file">{name}</b>
            {file && (
              <>
                <span className="live-code-status">{statusLabel(file.status)}</span>
                <span className="live-code-count add">+{file.additions}</span>
                {file.deletions > 0 && <span className="live-code-count del">-{file.deletions}</span>}
              </>
            )}
            {latestEvent && file && latestEvent.path === file.path && (
              <span className="live-code-time">{fmtTime(latestEvent.at)} 落盘</span>
            )}
          </div>
        ) : (
          <div className="live-code-title"><span className="live-code-dir">等待第一处代码改动…</span></div>
        )}
        <div className="live-code-actions">
          <button
            type="button"
            className={`file-pill${follow && !pinnedPath ? ' active' : ''}`}
            onClick={() => { setPinnedPath(null); setFollow(true); if (latestEvent) setChangedAt(latestEvent.at); }}
            title="新文件落盘时自动切到该文件"
          >
            {follow && !pinnedPath ? '跟随中' : '跟随最新'}
          </button>
          {targetPath && onOpenFullDiff && (
            <button type="button" className="btn-outline" onClick={() => onOpenFullDiff(targetPath)}>
              全量 Diff
            </button>
          )}
        </div>
      </header>

      {recentPaths.length > 1 && (
        <div className="live-code-tabs">
          {recentPaths.map(item => (
            <button
              key={item.path}
              type="button"
              className={`file-pill${targetPath === item.path ? ' active' : ''}`}
              onClick={() => { setPinnedPath(item.path); setFollow(false); }}
              title={item.path}
            >
              <span className="mono">{item.path.split('/').pop()}</span>
            </button>
          ))}
        </div>
      )}

      <div className="live-code-body mono">
        {loading && !file ? (
          <p className="live-code-empty">正在读取改动…</p>
        ) : error ? (
          <p className="live-code-empty">{error}</p>
        ) : !file ? (
          <p className="live-code-empty">
            还没有可展示的代码改动。一旦 AI 在 <span className="mono">{cwd}</span> 写入或修改文件，这里会立刻显示改了哪几行。
          </p>
        ) : file.binary ? (
          <p className="live-code-empty">该文件为二进制内容，无法逐行展示。</p>
        ) : rendered.length === 0 ? (
          <p className="live-code-empty">该文件暂无差异行（可能只是权限或换行变更）。</p>
        ) : (
          rendered.map((line, idx) => (
            <div key={idx} className={`live-code-line ${line.kind}`}>
              <span className="live-code-no">{line.kind === 'del' ? line.oldLine : line.newLine ?? ''}</span>
              <span className="live-code-text">
                {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : line.kind === 'hunk' ? '' : '  '}
                {line.text}
              </span>
            </div>
          ))
        )}
        {file?.truncated && <p className="live-code-empty">内容过长，仅展示前 400 行。</p>}
      </div>
    </section>
  );
}
