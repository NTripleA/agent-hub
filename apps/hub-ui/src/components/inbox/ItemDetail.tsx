'use client';

import type { InboxDetail, InboxMedia } from '@contract';
import { age, shortWhen } from '@/lib/time';
import { ActionBar } from './ActionBar';
import { ApprovalDetails } from './ApprovalDetails';
import { AudioPlayer } from './AudioPlayer';

const KIND_VERB = { approval: 'approve', review: 'review', question: 'answer', error: 'error' } as const;

function contextLine(detail: InboxDetail): string {
  const { context, item } = detail;
  const where = context.cardKey ?? context.threadTitle ?? item.subtitle;
  const parts = [where, context.folderName && context.folderName !== where ? context.folderName : null, KIND_VERB[item.kind], age(item.created_at)];
  return parts.filter(Boolean).join(' · ');
}

function lede(detail: InboxDetail): string | null {
  const { item, approval } = detail;
  if (item.status === 'snoozed' && item.snoozed_until) {
    return `Snoozed until ${shortWhen(item.snoozed_until)}.`;
  }
  if (item.kind === 'review') {
    return 'Nothing goes further until you approve.';
  }
  if (item.kind === 'question') {
    return 'The agent stopped to ask you this. Your answer goes to the same session.';
  }
  if (approval?.source === 'agent_request') {
    return 'Codex can’t push or upload by itself; the hub runs this for it once you approve.';
  }
  return null;
}

/** The status line shown once an item is resolved (the design's "Approved. …" line). */
function resolvedLine(detail: InboxDetail): string {
  const { item, approval } = detail;
  switch (item.resolution) {
    case 'approved':
      if (approval?.source === 'agent_request') {
        return 'Approved. The hub runs it once and sends Codex the output.';
      }
      if (approval && !approval.interrupted_at) {
        return `Allowed once. ${approval.agent === 'codex' ? 'Codex' : 'Claude Code'} is running it now.`;
      }
      return approval ? 'Approved. The same session continues, and this exact action is allowed once.' : 'Approved. The agent continues from here.';
    case 'sent_back':
      return item.kind === 'question' ? 'Answered. The agent continues with your answer.' : 'Sent back with your feedback. Nothing was approved.';
    case 'superseded':
      return 'Answered in CloudCLI.';
    case 'dismissed':
      return 'Dismissed.';
    default:
      return 'Done.';
  }
}

function Media({ media, compact }: { media: InboxMedia[]; compact: boolean }) {
  const audio = media.filter((file) => file.mime.startsWith('audio/'));
  const visual = media.filter((file) => file.mime.startsWith('image/') || file.mime.startsWith('video/'));
  const other = media.filter((file) => !audio.includes(file) && !visual.includes(file));
  return (
    <>
      {audio.map((file) => (
        <div key={file.id} className="field">
          <AudioPlayer media={file} compact={compact} />
          {audio.length > 1 ? <span className="file-name">{file.name}</span> : null}
        </div>
      ))}
      {visual.length ? (
        <div className="media-row">
          {visual.map((file) => (
            <div key={file.id} className="thumb">
              {file.mime.startsWith('image/')
                ? <img src={file.url} alt={file.name} loading="lazy" />
                : <video src={file.url} controls preload="metadata" playsInline />}
            </div>
          ))}
        </div>
      ) : null}
      {other.length ? (
        <div className="file-list">
          {other.map((file) => <a key={file.id} href={file.url} target="_blank" rel="noreferrer">{file.name}</a>)}
        </div>
      ) : null}
    </>
  );
}

export function ItemDetail({ detail, compact = false, onActed, onNext }: {
  detail: InboxDetail;
  compact?: boolean;
  onActed: (what: 'approved' | 'sent_back' | 'snoozed') => void;
  onNext?: (() => void) | null;
}) {
  const { item, approval, media } = detail;
  const steps = item.steps;
  const intro = lede(detail);
  return (
    <>
      <header className="pane-head">
        <span className={compact ? 'item-eyebrow urgent' : 'context'}>{contextLine(detail)}</span>
        <h2 data-testid="item-title">{item.title}</h2>
        {intro ? <span className="lede">{intro}</span> : null}
      </header>

      {media.length ? <Media media={media} compact={compact} /> : null}

      {steps.length ? (
        <div className="steps">
          <div className="steps-label">What the agent did</div>
          {steps.map((step, index) => (
            <div key={index} className="step">
              <span className={step.ok ? 'ok' : 'flag'} aria-label={step.ok ? 'done' : 'check this'}>{step.ok ? '✓' : '!'}</span>
              {step.text}
            </div>
          ))}
        </div>
      ) : null}

      {item.body_md ? <p className="body-text">{item.body_md}</p> : null}
      {approval ? <ApprovalDetails approval={approval} /> : null}

      {item.status === 'resolved' && approval?.result && !item.feedback && !onNext ? null : item.status === 'resolved' ? (
        <div className="status-line done" role="status" data-testid="resolved">
          {/* A command the hub ran already has its own status line above (ApprovalDetails). */}
          {approval?.result ? null : resolvedLine(detail)}
          {item.outbox_pending ? <><br /><span className="muted" data-testid="outbox-pending">The agent is still finishing its current step; it gets this as soon as it’s done.</span></> : null}
          {item.feedback ? <><br /><span className="muted">Your note: {item.feedback}</span></> : null}
          {onNext ? <><br /><button type="button" className="history-link" onClick={onNext}>Next item →</button></> : null}
        </div>
      ) : (
        <ActionBar key={item.id} detail={detail} onActed={onActed} />
      )}
    </>
  );
}
