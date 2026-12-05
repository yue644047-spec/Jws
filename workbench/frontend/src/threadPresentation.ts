import type { PipelineThread, StageRecord, StageStatus, ThreadStatus } from './types.js';

export function stagePresentationStatus(stage: StageRecord, status: ThreadStatus): StageStatus {
  return stage.status === 'running' && status !== 'running' ? 'skipped' : stage.status;
}

export function threadPresentation(thread: PipelineThread): { label: string; tone: string; description: string } {
  if (thread.status === 'running' && thread.question?.status === 'pending') return { label: '等待回答', tone: 'waiting', description: 'Agent 已暂停后续执行，请在会话中提交回答' };
  switch (thread.status) {
    case 'running': return { label: '执行中', tone: 'running', description: thread.stages.find(stage => stage.status === 'running')?.title ?? '正在处理当前任务' };
    case 'waiting_human': return { label: '待确认', tone: 'waiting', description: thread.pauseReason || '任务已暂停，请确认后继续' };
    case 'needs_rework': return { label: '待返工', tone: 'waiting', description: '验收未通过，可按验收意见继续修复' };
    case 'failed': return { label: '执行中断', tone: 'error', description: thread.lastError || '执行遇到问题，可补充说明后重试' };
    case 'cancelled': return { label: '已取消', tone: 'neutral', description: thread.lastError && !/^(任务已由用户取消|任务已取消|已取消)$/u.test(thread.lastError) ? thread.lastError : '可以继续执行，或发送新的需求' };
    case 'completed': return { label: thread.reviewDecision === 'PASS' ? '验收通过' : '已完成', tone: 'completed', description: thread.reviewDecision === 'PASS' ? '结果已通过验收，可查看成果与代码' : '本次任务已完成，可查看结果或继续讨论' };
    default: return { label: '未开始', tone: 'neutral', description: '发送需求开始协作' };
  }
}
