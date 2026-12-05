import type { ThreadMessage } from '../types';

export function ExecutionDetails({ tools, active = false }: { tools: NonNullable<ThreadMessage['toolEvents']>; active?: boolean }) {
  const errors = tools.filter(tool => tool.status === 'error').length;
  const running = active ? tools.filter(tool => tool.status === 'running').length : 0;
  return <details className="execution-details">
    <summary><span>执行记录</span><span className="execution-count">{tools.length} 次操作</span>{errors > 0 && <span className="execution-error">{errors} 次失败</span>}{running > 0 && <span className="execution-running">{running} 项进行中</span>}</summary>
    <div className="execution-list">
      {tools.map((tool, index) => <div className="execution-row" key={index}>
        <span className={`execution-result ${tool.status === 'error' ? 'error' : tool.status === 'running' && active ? 'running' : ''}`}>{tool.status === 'error' ? '失败' : tool.status === 'running' ? active ? '执行中' : '已中断' : '完成'}</span>
        <code>{tool.name}</code><span className="execution-detail" title={tool.path || tool.detail}>{tool.path || tool.detail}</span>
      </div>)}
    </div>
  </details>;
}
