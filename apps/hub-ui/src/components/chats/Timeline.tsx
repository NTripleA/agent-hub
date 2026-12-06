'use client';

/**
 * A chat's timeline (design: Chats): your messages, the agents' replies,
 * tool calls with their output, and the hub's markers: approvals with what
 * happened to them, and handoffs between agents. Messages from every session
 * of the thread are merged in time order.
 */
import Link from 'next/link';
import { useEffect, useState } from 'react';

import type { Agent, ChatApprovalMarker, ChatMessage, ChatView, HandoffView } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { AGENT_LABEL, HANDOFF_MARK, timeLabel, toolInputObject, toolSummary } from '@/lib/chat';
import { AlwaysAllow } from '../AlwaysAllow';
import { Markdown } from './Markdown';

type Entry =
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

export function Timeline({ messages, view, onChanged }: { messages: ChatMessage[]; view: ChatView; onChanged: () => void }) {
  return (
    <div className="timeline">
      {withHeaders(entries(messages, view)).map(({ entry, header }, index) => {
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
      {open ? <Lightbox url={open} onClose={() => setOpen(null)} /> : null}
      {message.files?.length ? (
        <div className="bubble-files">{message.files.map((file, index) => <span key={index} className="pill">{file.name ?? file.path?.split('/').at(-1) ?? 'file'}</span>)}</div>
      ) : null}
    </div>
  );
}

/** A picture from a message, full size in the page. Tap anywhere or press Escape to close. */
function Lightbox({ url, onClose }: { url: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label="Picture" onClick={onClose}>
      <img src={url} alt="Picture sent with this message, full size" />
      <div className="lightbox-bar" onClick={(event) => event.stopPropagation()}>
        <button type="button" className="btn btn-secondary btn-small" onClick={onClose} autoFocus>Close</button>
        <a className="btn btn-ghost btn-small" href={url} download>Save</a>
      </div>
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
  return (
    <div className={`marker${open ? ' marker-open' : ''}`}>
      <div className="marker-title">
        {AGENT_LABEL[approval.agent]} asked to run <span className="inline-code">{approval.summary}</span>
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
      ) : null}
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
