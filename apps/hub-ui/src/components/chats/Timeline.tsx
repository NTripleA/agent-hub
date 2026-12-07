'use client';

/**
 * A chat's timeline (design: Chats): your messages, the agents' replies,
 * tool calls with their output, and the hub's markers: approvals with what
 * happened to them, and handoffs between agents. Messages from every session
 * of the thread are merged in time order.
 */
import Link from 'next/link';
import { useState } from 'react';

import type { Agent, ChatApprovalMarker, ChatMessage, ChatView, HandoffView } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { AGENT_LABEL, HANDOFF_MARK, timeLabel, toolInputObject, toolSummary } from '@/lib/chat';
import { AlwaysAllow, AlwaysAllowBlocked } from '../AlwaysAllow';
import { Lightbox } from '../Lightbox';
import { QuestionCard } from '../QuestionCard';
import { Markdown } from './Markdown';

export type Entry =
  | { type: 'message'; at: string; message: ChatMessage; result: ChatMessage | null }
  | { type: 'approval'; at: string; approval: ChatApprovalMarker }
  | { type: 'handoff'; at: string; handoff: HandoffView };

/** Live tool results arrive as their own events; history folds them into the call. Pair them by tool id. */
function entries(messages: ChatMessage[], view: ChatView): Entry[] {
  const results = new Map<string, ChatMessage>();
  for (const message of messages) {
    if (message.kind === 'tool_result' && message.toolId) {
      results.set(message.toolId, message);
    }
  }
  const out: Entry[] = [];
  for (const message of messages) {
    if (message.kind === 'tool_result' && message.toolId && messages.some((other) => other.kind === 'tool_use' && other.toolId === message.toolId)) {
      continue;
    }
    if (!['text', 'thinking', 'tool_use', 'tool_result', 'error', 'complete'].includes(message.kind) && !message.contextCleared && !message.isCompactSummary) {
      continue;
    }
    if (message.kind === 'complete' && !message.aborted) {
      continue;
    }
    out.push({ type: 'message', at: message.timestamp, message, result: message.toolId ? results.get(message.toolId) ?? null : null });
  }
  for (const approval of view.thread?.approvals ?? []) {
    out.push({ type: 'approval', at: approval.receivedAt, approval });
  }
  for (const handoff of view.thread?.handoffs ?? []) {
    if (handoff.status === 'sent' && handoff.sentAt) {
      out.push({ type: 'handoff', at: handoff.sentAt, handoff });
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

function agentOf(view: ChatView, sessionId: string): Agent {
  return view.thread?.sessions.find((session) => session.sessionId === sessionId)?.agent ?? view.agent;
}

function sessionNote(view: ChatView, sessionId: string): string {
  const sessions = view.thread?.sessions ?? [];
  if (sessions.length < 2) {
    return '';
  }
  const ordinal = sessions.find((session) => session.sessionId === sessionId)?.ordinal;
  return ordinal ? ` · session ${ordinal}` : '';
}

/** An agent's name and time head each run of its messages: after your message, a marker, or another session. */
function withHeaders(list: Entry[]): Array<{ entry: Entry; header: boolean }> {
  return list.map((entry, index) => {
    if (entry.type !== 'message' || entry.message.role === 'user') {
      return { entry, header: false };
    }
    const before = list[index - 1];
    const header = !before || before.type !== 'message' || before.message.role === 'user' || before.message.sessionId !== entry.message.sessionId;
    return { entry, header };
  });
}

const STEP_KINDS = new Set(['tool_use', 'tool_result', 'thinking']);
const OPEN_APPROVAL = new Set(['live', 'waiting', 'interrupting']);

/** A tool call, a thinking block, or an approval that's been answered: folded into a turn's steps. */
function isStep(entry: Entry): boolean {
  return entry.type === 'message' ? STEP_KINDS.has(entry.message.kind) && !entry.message.contextCleared && !entry.message.isCompactSummary
    : entry.type === 'approval' && !OPEN_APPROVAL.has(entry.approval.status);
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** "Ran 6 commands, edited 2 files, thought twice": what a run of steps did, in words. */
export function stepsSummary(steps: Entry[]): string {
  const counts = new Map<string, number>();
  const files = { edited: new Set<string>(), read: new Set<string>() };
  let thoughts = 0;
  let approvals = 0;
  for (const entry of steps) {
    if (entry.type === 'approval') {
      approvals += 1;
      continue;
    }
    if (entry.type !== 'message') {
      continue;
    }
    if (entry.message.kind === 'thinking') {
      thoughts += 1;
      continue;
    }
    const { verb, target } = toolSummary(entry.message);
    if (verb === 'edit' || verb === 'write') {
      files.edited.add(target);
    } else if (verb === 'read') {
      files.read.add(target);
    } else {
      counts.set(verb, (counts.get(verb) ?? 0) + 1);
    }
  }
  const parts: string[] = [];
  const add = (verb: string, text: (count: number) => string) => {
    const count = counts.get(verb);
    if (count) {
      parts.push(text(count));
      counts.delete(verb);
    }
  };
  add('run', (n) => `ran ${plural(n, 'command')}`);
  if (files.edited.size) {
    parts.push(`edited ${plural(files.edited.size, 'file')}`);
  }
  if (files.read.size) {
    parts.push(`read ${plural(files.read.size, 'file')}`);
  }
  add('search', (n) => `searched ${n === 1 ? 'once' : `${n} times`}`);
  add('web', (n) => `${plural(n, 'web lookup')}`);
  add('agent', (n) => `ran ${plural(n, 'sub-agent')}`);
  add('plan', () => 'updated the plan');
  add('hub', (n) => `${plural(n, 'hub step')}`);
  const other = [...counts.values()].reduce((sum, n) => sum + n, 0);
  if (other) {
    parts.push(plural(other, 'other step'));
  }
  if (thoughts) {
    parts.push(thoughts === 1 ? 'thought once' : `thought ${thoughts} times`);
  }
  if (approvals) {
    parts.push(plural(approvals, 'approval'));
  }
  const text = parts.join(', ');
  return text ? text[0]!.toUpperCase() + text.slice(1) : 'Steps';
}

type Item =
  | { kind: 'entry'; entry: Entry; header: boolean }
  | { kind: 'steps'; entries: Entry[]; header: boolean; first: Entry }
  | { kind: 'recap'; key: string; minutes: number; steps: Entry[] };

const RECAP_MINUTES = 3;
const RECAP_STEPS = 15;

/** Steps fold into one line per stretch; a long finished turn ends with a recap (what it did, how long it took). */
function layout(list: Array<{ entry: Entry; header: boolean }>, running: boolean): Item[] {
  const items: Item[] = [];
  let pending: Array<{ entry: Entry; header: boolean }> = [];
  const flush = () => {
    if (pending.length >= 2) {
      items.push({ kind: 'steps', entries: pending.map((row) => row.entry), header: pending[0]!.header, first: pending[0]!.entry });
    } else {
      items.push(...pending.map((row) => ({ kind: 'entry' as const, entry: row.entry, header: row.header })));
    }
    pending = [];
  };
  let turn: Entry[] = [];
  const endTurn = (last: boolean) => {
    const steps = turn.filter(isStep);
    if (turn.length > 1 && !(last && running)) {
      const minutes = (Date.parse(turn.at(-1)!.at) - Date.parse(turn[0]!.at)) / 60_000;
      if (minutes >= RECAP_MINUTES || steps.length >= RECAP_STEPS) {
        items.push({ kind: 'recap', key: `recap-${turn[0]!.at}`, minutes, steps });
      }
    }
    turn = [];
  };
  for (const row of list) {
    const userMessage = row.entry.type === 'message' && row.entry.message.role === 'user' && row.entry.message.kind === 'text';
    if (userMessage) {
      flush();
      endTurn(false);
    }
    if (!userMessage) {
      turn.push(row.entry);
    }
    if (isStep(row.entry)) {
      pending.push(row);
    } else {
      flush();
      items.push({ kind: 'entry', entry: row.entry, header: row.header });
    }
  }
  flush();
  endTurn(true);
  return items;
}

export function Timeline({ messages, view, onChanged }: { messages: ChatMessage[]; view: ChatView; onChanged: () => void }) {
  const items = layout(withHeaders(entries(messages, view)), view.run.running);
  return (
    <div className="timeline">
      {items.map((item, index) => {
        if (item.kind === 'recap') {
          return <Recap key={`${item.key}-${index}`} minutes={item.minutes} steps={item.steps} />;
        }
        if (item.kind === 'steps') {
          const first = item.first;
          const sessionId = first.type === 'message' ? first.message.sessionId : view.sessionId;
          const agent = agentOf(view, sessionId);
          return (
            <div key={`steps-${first.type === 'message' ? first.message.id : index}-${index}`} className="turn">
              {item.header ? <div className="turn-head"><AgentGlyph agent={agent} />{AGENT_LABEL[agent]}{sessionNote(view, sessionId)} · {timeLabel(first.at)}</div> : null}
              <Steps entries={item.entries} view={view} onChanged={onChanged} />
            </div>
          );
        }
        const { entry, header } = item;
        const key = `${entry.type}-${entry.type === 'message' ? entry.message.id : entry.type === 'approval' ? entry.approval.id : entry.handoff.id}-${index}`;
        if (entry.type === 'approval') {
          return <ApprovalMarker key={key} approval={entry.approval} onChanged={onChanged} />;
        }
        if (entry.type === 'handoff') {
          return <HandoffDivider key={key} handoff={entry.handoff} />;
        }
        const { message } = entry;
        if (message.role === 'user' && message.kind === 'text') {
          return <UserMessage key={key} message={message} />;
        }
        const agent = agentOf(view, message.sessionId);
        return (
          <div key={key} className="turn">
            {header ? (
              <div className="turn-head"><AgentGlyph agent={agent} />{AGENT_LABEL[agent]}{sessionNote(view, message.sessionId)} · {timeLabel(message.timestamp)}</div>
            ) : null}
            <AgentPart message={message} result={entry.result} />
          </div>
        );
      })}
    </div>
  );
}

/** A stretch of tool calls and thinking, folded to one line; open it to see each step. While one runs, it says which. */
function Steps({ entries: steps, view, onChanged }: { entries: Entry[]; view: ChatView; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const last = steps.at(-1)!;
  const runningStep = view.run.running && last.type === 'message' && last.message.kind === 'tool_use' && !last.message.toolResult && !last.result
    ? toolSummary(last.message) : null;
  return (
    <div className={`steps${open ? ' open' : ''}`}>
      <button type="button" className="steps-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg className="steps-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
        <span>{stepsSummary(steps)}</span>
        {runningStep ? <span className="steps-now"> · now: {runningStep.verb} <span className="mono">{runningStep.target}</span></span> : null}
      </button>
      {open ? (
        <div className="steps-list">
          {steps.map((entry, index) => (entry.type === 'approval'
            ? <ApprovalMarker key={`a-${entry.approval.id}-${index}`} approval={entry.approval} onChanged={onChanged} />
            : entry.type === 'message' ? <AgentPart key={`m-${entry.message.id}-${index}`} message={entry.message} result={entry.result} /> : null))}
        </div>
      ) : null}
    </div>
  );
}

/** The end of a long turn: how long it took and what it did, for when you come back to it. */
function Recap({ minutes, steps }: { minutes: number; steps: Entry[] }) {
  const edited = [...new Set(steps.flatMap((entry) => (entry.type === 'message' && entry.message.kind === 'tool_use'
    && ['edit', 'write'].includes(toolSummary(entry.message).verb) ? [toolSummary(entry.message).target.split('/').at(-1) ?? ''] : [])))].filter(Boolean);
  const took = minutes < 1 ? 'under a minute' : minutes < 90 ? `${Math.round(minutes)} min` : `${(minutes / 60).toFixed(1)} h`;
  return (
    <div className="recap" role="note" aria-label="Turn recap">
      <span className="recap-label">Recap</span>
      <span>
        {took} · {steps.length ? stepsSummary(steps).toLowerCase() : 'no steps'}
        {edited.length ? <> · changed {edited.slice(0, 6).map((name, index) => <span key={name}>{index ? ', ' : ' '}<span className="mono">{name}</span></span>)}{edited.length > 6 ? ` and ${edited.length - 6} more` : ''}</> : null}
      </span>
    </div>
  );
}

export function AgentGlyph({ agent }: { agent: Agent }) {
  return agent === 'codex' ? (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /></svg>
  ) : (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4" /></svg>
  );
}

function UserMessage({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState<string | null>(null);
  const content = message.content ?? '';
  if (content.startsWith(HANDOFF_MARK)) {
    return (
      <details className="hub-note">
        <summary>{/back in this conversation|continuing a conversation/.test(content) ? 'The hub passed on the handoff summary' : 'The hub asked for a handoff summary'} · {timeLabel(message.timestamp)}</summary>
        <div className="body-text">{content.slice(HANDOFF_MARK.length).trim()}</div>
      </details>
    );
  }
  return (
    <div className="bubble">
      {content ? <Markdown text={content} /> : null}
      {message.images?.length ? (
        <div className="bubble-images">
          {message.images.map((url, index) => (
            <button key={url} type="button" aria-label={`Open picture ${index + 1} full size`} onClick={() => setOpen(url)}>
              <img src={url} alt={`Picture ${index + 1} sent with this message`} loading="lazy" />
            </button>
          ))}
        </div>
      ) : null}
      {open ? <Lightbox url={open} alt="Picture sent with this message, full size" onClose={() => setOpen(null)} /> : null}
      {message.files?.length ? (
        <div className="bubble-files">{message.files.map((file, index) => <span key={index} className="pill">{file.name ?? file.path?.split('/').at(-1) ?? 'file'}</span>)}</div>
      ) : null}
    </div>
  );
}

function AgentPart({ message, result }: { message: ChatMessage; result: ChatMessage | null }) {
  if (message.contextCleared) {
    return <div className="divider-line"><span>Context cleared. The agent remembers nothing above this line.</span></div>;
  }
  if (message.isCompactSummary) {
    return (
      <details className="hub-note">
        <summary>Conversation compacted</summary>
        <div className="body-text">{message.content}</div>
      </details>
    );
  }
  switch (message.kind) {
    case 'text':
      return message.content ? <Markdown text={message.content} /> : null;
    case 'thinking':
      return message.content ? (
        <details className="thinking">
          <summary>Thinking</summary>
          <div className="body-text">{message.content}</div>
        </details>
      ) : null;
    case 'tool_use':
    case 'tool_result':
      return <ToolCall message={message} result={result} />;
    case 'error':
      return <p className="status-line error" role="status">{typeof message.error === 'string' ? message.error : message.content ?? 'Something went wrong.'}</p>;
    case 'complete':
      return <p className="muted small">Stopped.</p>;
    default:
      return null;
  }
}

function ToolCall({ message, result }: { message: ChatMessage; result: ChatMessage | null }) {
  const { verb, target } = message.kind === 'tool_use' ? toolSummary(message) : { verb: 'output', target: '' };
  const output = message.toolResult?.content ?? result?.content ?? result?.toolResult?.content ?? (message.kind === 'tool_result' ? message.content : undefined);
  const failed = Boolean(message.toolResult?.isError || result?.toolResult?.isError);
  const input = toolInputObject(message.toolInput);
  const pending = message.kind === 'tool_use' && output === undefined && !message.toolResult;
  return (
    <details className={`tool${failed ? ' failed' : ''}`}>
      <summary>
        <span className="tool-verb">{verb}</span>
        <span className="tool-target">{target}</span>
        {pending ? <span className="tool-state">running…</span> : failed ? <span className="tool-state error">failed</span> : null}
      </summary>
      {input ? <pre className="code">{typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2)}</pre> : null}
      {output !== undefined ? <pre className={`code${failed ? ' diff-old' : ''}`}>{output || '(no output)'}</pre> : null}
    </details>
  );
}

function approvalLines(approval: ChatApprovalMarker): Array<{ at: string; text: string; tone: '' | 'warn' | 'ok' }> {
  const lines: Array<{ at: string; text: string; tone: '' | 'warn' | 'ok' }> = [
    { at: approval.receivedAt, text: approval.source === 'live_prompt' ? 'Asked live · in your Inbox' : 'Asked the hub · in your Inbox', tone: '' },
  ];
  if (approval.interruptedAt) {
    lines.push({ at: approval.interruptedAt, text: 'No answer in time · paused, waiting for you', tone: 'warn' });
  }
  if (approval.decidedAt) {
    const where = approval.decidedVia === 'phone' ? ' from phone' : approval.decidedVia === 'desktop' ? ' from the desktop' : '';
    const text = approval.decision === 'allow'
      ? `Approved${where} · allowed once${approval.interruptedAt ? ' · same session continued' : ''}`
      : `Sent back${where}`;
    lines.push({ at: approval.decidedAt, text, tone: approval.decision === 'allow' ? 'ok' : '' });
  } else if (approval.status === 'expired' || approval.status === 'cancelled') {
    lines.push({ at: approval.receivedAt, text: approval.status === 'expired' ? 'Expired' : 'Cancelled', tone: '' });
  }
  return lines;
}

function ApprovalMarker({ approval, onChanged }: { approval: ChatApprovalMarker; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = approval.status === 'live' || approval.status === 'waiting' || approval.status === 'interrupting';
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  if (approval.questions && approval.status === 'live') {
    return (
      <div className="marker marker-open">
        <div className="marker-title">{AGENT_LABEL[approval.agent]} asks you</div>
        <QuestionCard questions={approval.questions} busy={busy} onAnswer={(answers) => void act(() => api.answerQuestions(approval.id, answers))} />
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    );
  }
  return (
    <div className={`marker${open ? ' marker-open' : ''}`}>
      <div className="marker-title">
        {approval.questions ? <>{AGENT_LABEL[approval.agent]} asked: <span>{approval.summary}</span></>
          : <>{AGENT_LABEL[approval.agent]} asked to run <span className="inline-code">{approval.summary}</span></>}
      </div>
      <div className="marker-lines">
        {approvalLines(approval).map((line, index) => (
          <div key={index} className="marker-line">
            <span className="mono">{timeLabel(line.at)}</span>
            <span className={line.tone === 'warn' ? 'warn-text' : line.tone === 'ok' ? 'accent-text' : undefined}>{line.text}</span>
          </div>
        ))}
      </div>
      {open ? (
        <div className="buttons">
          {approval.status === 'live' ? (
            <button type="button" className="btn btn-primary btn-small" disabled={busy} onClick={() => void act(() => api.answerPrompt(approval.id, true))}>Allow once</button>
          ) : approval.status === 'waiting' && approval.itemId ? (
            <button type="button" className="btn btn-primary btn-small" disabled={busy} onClick={() => void act(() => api.approve(approval.itemId!, ''))}>Approve and continue</button>
          ) : null}
          {approval.itemId ? <Link className="btn btn-secondary btn-small" href={`/inbox/?item=${encodeURIComponent(approval.itemId)}`}>Open in Inbox</Link> : null}
        </div>
      ) : null}
      {open && approval.remember && (approval.status === 'live' || approval.itemId) ? (
        <AlwaysAllow rules={approval.remember.rules} busy={busy}
          onPick={(scope) => void act(() => (approval.status === 'live' ? api.answerPrompt(approval.id, true, scope) : api.approve(approval.itemId!, '', scope)))} />
      ) : open && approval.rememberBlocked ? <AlwaysAllowBlocked reason={approval.rememberBlocked} /> : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </div>
  );
}

function HandoffDivider({ handoff }: { handoff: HandoffView }) {
  const [open, setOpen] = useState(false);
  const label = handoff.direction === 'forward'
    ? `Handed to ${AGENT_LABEL[handoff.toAgent]} · new session from a handoff summary`
    : `Back to ${AGENT_LABEL[handoff.toAgent]} · same session, with a summary of what ${AGENT_LABEL[handoff.fromAgent]} did`;
  return (
    <>
      <div className="divider-line">
        <span><AgentGlyph agent={handoff.toAgent} /> {label} · {timeLabel(handoff.sentAt ?? handoff.createdAt)}</span>
        <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide summary' : 'View summary'}</button>
      </div>
      {open ? (
        <div className="summary-box">
          <div className="label">Handoff summary · written by {AGENT_LABEL[handoff.fromAgent]}{handoff.editedByUser ? ', edited by you' : ''}</div>
          <Markdown text={handoff.summary} />
        </div>
      ) : null}
    </>
  );
}
