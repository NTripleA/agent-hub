'use client';

/**
 * A card, opened (or a new one): title, description, stages, what it waits
 * on, where it is, and what happened to it. Moving it here works on a phone,
 * where there's no drag and drop.
 */
import Link from 'next/link';
import { useEffect, useState } from 'react';

import type { BoardDetail, CardColumn, CardEvent, CardView, StageRole } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { COLUMN_LABEL, COLUMNS, REASON_LABEL, ROLE_LABEL, STAGES } from '@/lib/board';
import { timeLabel } from '@/lib/chat';

type Props = {
  board: BoardDetail;
  cards: CardView[];
  /** null: a new card. */
  card: CardView | null;
  onClose: () => void;
  onChanged: () => void;
};

function eventText(event: CardEvent): string {
  const detail = event.detail as Record<string, string | number | undefined>;
  const who = event.actor === 'helper' ? 'Hub' : event.actor === 'user' ? 'You' : event.actor === 'orchestrator' ? 'Orchestrator' : 'Worker';
  switch (event.kind) {
    case 'created':
      return `${who} created it in ${COLUMN_LABEL[(detail.column as CardColumn) ?? 'draft']}`;
    case 'moved':
      return `${who} moved it · ${COLUMN_LABEL[detail.from as CardColumn] ?? detail.from} → ${COLUMN_LABEL[detail.to as CardColumn] ?? detail.to}${detail.detail ? ` · ${detail.detail}` : ''}`;
    case 'dispatched':
      return `${detail.role} started on ${detail.agent === 'codex' ? 'Codex' : 'Claude Code'}${detail.model ? ` · ${detail.model}` : ''}${Number(detail.attempt) > 1 ? ` · attempt ${detail.attempt}` : ''}`;
    case 'reported':
      return `Worker reported ${detail.status}: ${detail.summary}`;
    case 'nudged':
      return 'Hub asked the worker for its report';
    case 'retried':
      return `Hub retried after an error: ${detail.error}`;
    case 'switched_agent':
      return `Hub switched to ${detail.to === 'codex' ? 'Codex' : 'Claude Code'} (plan limit)`;
    case 'approved':
      return `You approved the ${detail.purpose === 'spec_review' ? 'spec' : 'stage'}`;
    default:
      return `${who}: ${event.kind}`;
  }
}

export function CardDrawer({ board, cards, card, onClose, onChanged }: Props) {
  const [title, setTitle] = useState(card?.title ?? '');
  const [body, setBody] = useState(card?.body ?? '');
  const [pipeline, setPipeline] = useState<StageRole[]>(card?.pipeline ?? ['build']);
  const [deps, setDeps] = useState<string[]>(card?.deps.map((dep) => dep.id) ?? []);
  const [events, setEvents] = useState<CardEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cardId = card?.id ?? null;
  const updatedAt = card?.updatedAt ?? '';

  useEffect(() => {
    if (!cardId) {
      return undefined;
    }
    const controller = new AbortController();
    api.cardEvents(cardId, controller.signal).then(setEvents, () => undefined);
    return () => controller.abort();
  }, [cardId, updatedAt]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const act = async (work: () => Promise<unknown>, close = false) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      onChanged();
      if (close) {
        onClose();
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const locked = card?.column === 'picked_up';
  const dirty = card ? title !== card.title || body !== card.body || pipeline.join() !== card.pipeline.join()
    || deps.slice().sort().join() !== card.deps.map((dep) => dep.id).sort().join() : title.trim().length > 0;
  // Cards it can wait on: not itself, and not done (unless it already waits on one that finished since).
  const others = cards.filter((other) => other.id !== cardId && (other.column !== 'done' || deps.includes(other.id)));
  const save = () => (card
    ? api.updateCard(card.id, { title, body, ...(locked ? {} : { pipeline }), deps })
    : Promise.reject(new Error('no card')));

  return (
    <div className="drawer-backdrop" onClick={(event) => { if (event.target === event.currentTarget) { onClose(); } }}>
      <aside role="dialog" aria-label={card ? `${card.key} ${card.title}` : 'New card'} className="drawer">
        <header className="drawer-head">
          <span className="mono muted">{card?.key ?? `${board.cardPrefix}-…`}</span>
          {card ? <span className={`pill${card.column === 'needs_you' ? ' warn' : card.column === 'picked_up' ? ' on' : ''}`}>{COLUMN_LABEL[card.column]}</span> : null}
          <button type="button" className="icon-btn small" aria-label="Close" onClick={onClose}>×</button>
        </header>

        {card?.column === 'needs_you' ? (
          <div className="status-line live">
            <strong>{card.needsYouReason ? REASON_LABEL[card.needsYouReason] : 'Needs you'}.</strong> {card.needsYouDetail}
            {card.openItemId ? <> <Link href={`/inbox/?item=${encodeURIComponent(card.openItemId)}`}>Open in Inbox</Link></> : null}
          </div>
        ) : null}
        {card?.lastSummary ? <div className="status-line done"><span className="label">Latest report</span><br />{card.lastSummary}</div> : null}

        <div className="field">
          <label htmlFor="card-title" className="label">Title</label>
          <input id="card-title" className="input input-wide" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} />
        </div>
        <div className="field">
          <label htmlFor="card-body" className="label">What to do</label>
          <textarea id="card-body" className="input input-wide card-body" rows={6} value={body} onChange={(event) => setBody(event.target.value)}
            placeholder="What to build or find out, and how to tell it's done." />
        </div>

        <div className="field">
          <span className="label">Stages{locked ? ' (fixed while a worker is on it)' : ''}</span>
          <div className="stage-row">
            {pipeline.map((stage, index) => (
              <span key={`${stage}-${index}`} className={`stage-chip${card && index === card.stageIndex && card.column !== 'done' ? ' current' : ''}`}>
                {stage}
                <span className="muted small"> · {board.roles.find((role) => role.role === stage)?.agent === 'codex' ? 'Codex' : 'Claude'}</span>
                {!locked && pipeline.length > 1 ? (
                  <button type="button" aria-label={`Remove ${stage} stage`} onClick={() => setPipeline(pipeline.filter((_, other) => other !== index))}>×</button>
                ) : null}
              </span>
            ))}
            {!locked && pipeline.length < 6 ? (
              <select aria-label="Add a stage" className="input" value="" onChange={(event) => {
                if (event.target.value) {
                  setPipeline([...pipeline, event.target.value as StageRole]);
                }
              }}>
                <option value="">+ stage</option>
                {STAGES.map((stage) => <option key={stage} value={stage}>{ROLE_LABEL[stage]} ({stage})</option>)}
              </select>
            ) : null}
          </div>
          <span className="hint">Each stage is one worker session, in order. After a spec, you review it before building starts.</span>
        </div>

        {others.length > 0 ? (
          <fieldset className="field deps">
            <legend className="label">Waits on</legend>
            {others.map((other) => (
              <label key={other.id} className="toggle small">
                <input type="checkbox" checked={deps.includes(other.id)}
                  onChange={(event) => setDeps(event.target.checked ? [...deps, other.id] : deps.filter((dep) => dep !== other.id))} />
                <span><span className="mono">{other.key}</span> {other.title}{other.column === 'done' ? ' (done)' : ''}</span>
              </label>
            ))}
          </fieldset>
        ) : null}

        {error ? <p className="form-error" role="alert">{error}</p> : null}

        <div className="buttons">
          {card ? (
            <button type="button" className="btn btn-primary btn-small" disabled={busy || !dirty || !title.trim()} onClick={() => void act(save)}>Save</button>
          ) : (
            <>
              <button type="button" className="btn btn-primary btn-small" disabled={busy || !title.trim()}
                onClick={() => void act(() => api.newCard(board.id, { title, body, pipeline, deps, column: 'draft' }), true)}>
                Add to Draft
              </button>
              <button type="button" className="btn btn-secondary btn-small" disabled={busy || !title.trim()}
                onClick={() => void act(() => api.newCard(board.id, { title, body, pipeline, deps, column: 'ready' }), true)}>
                Add to Ready
              </button>
            </>
          )}
          {card?.sessionId ? <Link className="btn btn-ghost btn-small" href={`/chats/?chat=${encodeURIComponent(card.sessionId)}`}>Open the worker’s session</Link> : null}
        </div>

        {card ? (
          <div className="field">
            <span className="label">Move to</span>
            <div className="move-row">
              {COLUMNS.filter((column) => column.key !== card.column && column.key !== 'picked_up').map((column) => (
                <button key={column.key} type="button" className="chip" disabled={busy}
                  onClick={() => void act(() => api.updateCard(card.id, { column: column.key }))}>
                  {column.label}
                </button>
              ))}
              {card.column === 'draft' ? (
                <button type="button" className="chip danger" disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Delete ${card.key}?`)) {
                      void act(() => api.deleteCard(card.id), true);
                    }
                  }}>
                  Delete
                </button>
              ) : null}
            </div>
            {card.column === 'picked_up' ? <span className="hint">Moving it out of Picked up stops its worker.</span> : null}
          </div>
        ) : null}

        {events.length > 0 ? (
          <div className="field">
            <span className="label">What happened</span>
            <ol className="events">
              {events.slice().reverse().map((event) => (
                <li key={event.id}><span className="mono muted">{timeLabel(event.at)}</span><span>{eventText(event)}</span></li>
              ))}
            </ol>
          </div>
        ) : null}
      </aside>
    </div>
  );
}
