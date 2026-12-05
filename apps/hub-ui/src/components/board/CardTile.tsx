'use client';

/** One card on the board (design: Board). What its footer says depends on its column. */
import type { CardView, RoleConfig } from '@contract';
import { doneLine, elapsed, pipelineBadge, REASON_LABEL, SHORT_AGENT } from '@/lib/board';

type Props = {
  card: CardView;
  roles: RoleConfig[];
  now: number;
  draggable: boolean;
  onOpen: () => void;
  onDragStart: () => void;
};

export function CardTile({ card, roles, now, draggable, onOpen, onDragStart }: Props) {
  const waiting = card.deps.filter((dep) => !dep.done).map((dep) => dep.key);
  return (
    <article className={`card-tile col-${card.column}`} draggable={draggable} data-card={card.key}
      onDragStart={(event) => {
        event.dataTransfer.setData('text/plain', card.id);
        event.dataTransfer.effectAllowed = 'move';
        onDragStart();
      }}>
      <button type="button" className="card-open" onClick={onOpen} aria-label={`${card.key} ${card.title}`}>
        <span className="card-key mono">{card.key}</span>
        <span className="card-title">{card.title}</span>
        <span className="card-foot">
          {card.column === 'draft' ? (
            card.stageIndex > 0 && card.next
              ? <><span>Next: {SHORT_AGENT[card.next.agent]} · {card.next.role}</span><span className="muted">earlier stages done</span></>
              : <span className="muted">No agent yet · assigned on Ready</span>
          ) : null}
          {card.column === 'ready' ? (
            <>
              {card.next ? <span>Next: {card.next.agent === 'claude' ? 'Claude Code' : 'Codex'}</span> : null}
              {waiting.length ? <span className="warn-text">waits on {waiting.join(', ')}</span> : null}
            </>
          ) : null}
          {card.column === 'picked_up' && card.current ? (
            <>
              <span>{card.current.agent === 'claude' ? 'Claude Code' : 'Codex'} · {card.current.model ?? 'default'}</span>
              <span className="mono muted" title="Time on this stage">{elapsed(card.stageStartedAt, now)}</span>
            </>
          ) : null}
          {card.column === 'needs_you' ? (
            <span className="warn-text">{card.needsYouDetail ?? (card.needsYouReason ? REASON_LABEL[card.needsYouReason] : 'Needs you')}</span>
          ) : null}
          {card.column === 'done' ? <span className="muted">{doneLine(card) || 'done'}</span> : null}
        </span>
        {card.column !== 'done' && card.pipeline.length > 1 ? <span className="card-pipeline">{pipelineBadge(card, roles)}</span> : null}
      </button>
    </article>
  );
}
