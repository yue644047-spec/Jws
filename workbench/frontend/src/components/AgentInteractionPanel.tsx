import { useState } from 'react';
import { studioApi } from '../api';
import type { AgentQuestion } from '../../../shared/plugins';
import type { PipelineThread } from '../types';

export function QuestionForm({ threadId, question, onThreadUpdated }: { threadId: string; question: AgentQuestion; onThreadUpdated: (thread: PipelineThread) => void }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <form className="agent-question" aria-label="回答 Agent 的问题" onSubmit={event => {
    event.preventDefault();
    if (busy || !selected.length && !text.trim()) return;
    setBusy(true); setError('');
    void studioApi.answerQuestion(threadId, question.id, { selected, text }).then(onThreadUpdated)
      .catch(error => setError(error instanceof Error ? error.message : '回答未提交，请重试'))
      .finally(() => setBusy(false));
  }}>
    <span className="badge-soft">等待你的回答</span>
    <fieldset disabled={busy}>
      <legend>{question.question}</legend>
      {question.options.length > 0 && <p className="plugin-note">{question.multiple ? '可以选择多项，也可以直接填写回答。' : '选择一项，或直接填写回答。'}</p>}
      {question.options.map(option => <label className={`agent-question-option${selected.includes(option.label) ? ' selected' : ''}`} key={option.label}>
        <input type={question.multiple ? 'checkbox' : 'radio'} name={`question-${question.id}`} checked={selected.includes(option.label)} onChange={event => setSelected(previous => question.multiple ? event.target.checked ? [...previous, option.label] : previous.filter(value => value !== option.label) : [option.label])} />
        <span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
      </label>)}
      <label className="plugin-field"><span>{question.options.length ? '补充或直接填写回答' : '你的回答'}</span><textarea className="textarea-box" rows={3} maxLength={4000} value={text} onChange={event => setText(event.target.value)} /></label>
    </fieldset>
    {error && <p role="alert" className="plugin-error">{error}</p>}
    <div className="plugin-actions"><button className="btn-primary" type="submit" disabled={busy || !selected.length && !text.trim()}>{busy ? '正在提交…' : '提交回答并继续'}</button><span className="plugin-note">提交后继续当前任务</span></div>
  </form>;
}

export function AgentInteractionPanel({ thread, onThreadUpdated }: { thread: PipelineThread; onThreadUpdated: (thread: PipelineThread) => void }) {
  // 只展示属于当前这一轮用户任务的执行计划；更早轮次残留的历史计划不再钉在对话最底部。
  const lastTurnStartAt = [...thread.messages]
    .reverse()
    .find(message => message.role === 'user' && !message.text.startsWith('回答：'))?.createdAt ?? 0;
  const plan = thread.agentPlan && thread.agentPlan.updatedAt >= lastTurnStartAt ? thread.agentPlan : undefined;
  // 待回答的问题卡片已经渲染在消息流里（id 与 question.id 一致），底部只在实际没有卡片时兜底。
  const hasQuestionCard = thread.question ? thread.messages.some(message => message.id === thread.question!.id) : false;
  return <>
    {plan && <details key={`${thread.id}-${String(plan.updatedAt)}`} className="agent-plan" open={thread.status === 'running'}>
      <summary>执行计划 <span>{plan.steps.filter(step => step.status === 'completed').length} / {plan.steps.length} 已完成</span></summary>
      {plan.explanation && <p className="plugin-note">{plan.explanation}</p>}
      <ol>{plan.steps.map((step, index) => <li className={`plan-${step.status}`} key={index}><span className="agent-plan-state">{step.status === 'completed' ? '已完成' : step.status === 'in_progress' ? thread.status === 'running' ? '进行中' : '已中断' : '待执行'}</span><span>{step.step}</span></li>)}</ol>
    </details>}
    {thread.question?.status === 'pending' && !hasQuestionCard && <QuestionForm key={thread.question.id} threadId={thread.id} question={thread.question} onThreadUpdated={onThreadUpdated} />}
    {thread.question?.status === 'interrupted' && !hasQuestionCard && <div className="agent-question"><strong>上次问答因服务重启中断</strong><p>{thread.question.question}</p><p className="plugin-note">点击“继续执行”核对任务并重新提问。</p></div>}
  </>;
}
