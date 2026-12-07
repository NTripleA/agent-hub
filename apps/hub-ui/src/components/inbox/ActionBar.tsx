'use client';

import { useId, useRef, useState } from 'react';

import type { InboxDetail } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { snoozeChoices } from '@/lib/time';
import { AlwaysAllow, AlwaysAllowBlocked } from '../AlwaysAllow';
import { QuestionCard } from '../QuestionCard';

/**
 * Approve / Send back with feedback / Snooze, from the Inbox design.
 * Questions get an answer box instead of Approve.
 */
export function ActionBar({ detail, onActed }: { detail: InboxDetail; onActed: (what: 'approved' | 'sent_back' | 'snoozed') => void }) {
  const { item, approval } = detail;
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [snoozing, setSnoozing] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const fieldId = useId();

  const question = item.kind === 'question';
  const blocked = approval && (approval.status === 'interrupting' || approval.status === 'resuming');
  const primaryLabel = item.primary_label ?? (approval?.status === 'live' ? 'Allow once' : 'Approve and continue');

  const act = async (label: string, work: () => Promise<unknown>, what: 'approved' | 'sent_back' | 'snoozed') => {
    setBusy(label);
    setError(null);
    try {
      await work();
      setFeedback('');
      setSnoozing(false);
      onActed(what);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const sendBack = () => {
    const text = feedback.trim();
    if (!text) {
      setError(question ? 'Type your answer first.' : 'Say what to change, so the agent knows what to do.');
      box.current?.focus();
      return;
    }
    void act('send-back', () => api.sendBack(item.id, text), 'sent_back');
  };

  if (approval?.questions && approval.status === 'live') {
    return (
      <div className="actions">
        <QuestionCard questions={approval.questions} busy={busy !== null}
          onAnswer={(answers) => void act('answer', () => api.answerQuestions(approval.id, answers), 'approved')} />
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>
    );
  }
  return (
    <form className="actions" onSubmit={(event) => event.preventDefault()}>
      <label htmlFor={fieldId} className="label">
        {question ? 'Your answer' : 'Feedback for the agent (optional)'}
      </label>
      <textarea
        id={fieldId}
        ref={box}
        rows={3}
        value={feedback}
        onChange={(event) => setFeedback(event.target.value)}
        placeholder={question ? 'Type your answer' : approval ? 'e.g. Push to a branch instead of main' : 'e.g. Fix the loop at 41:10, then upload'}
        maxLength={4000}
      />
      <div className="buttons">
        {question ? (
          <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={sendBack}>
            {busy === 'send-back' ? 'Sending…' : 'Send answer'}
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy !== null || Boolean(blocked)}
              onClick={() => void act('approve', () => api.approve(item.id, feedback.trim()), 'approved')}
            >
              {busy === 'approve' ? 'Working…' : primaryLabel}
            </button>
            <button type="button" className="btn btn-secondary" disabled={busy !== null || Boolean(blocked)} onClick={sendBack}>
              {busy === 'send-back' ? 'Sending…' : 'Send back with feedback'}
            </button>
          </>
        )}
        <button type="button" className="btn btn-ghost" aria-expanded={snoozing} disabled={busy !== null} onClick={() => setSnoozing((open) => !open)}>
          Snooze
        </button>
      </div>
      {!question && approval?.remember && !blocked ? (
        <AlwaysAllow rules={approval.remember.rules} busy={busy !== null}
          onPick={(scope) => void act('approve', () => api.approve(item.id, feedback.trim(), scope), 'approved')} />
      ) : !question && approval?.rememberBlocked && !blocked ? <AlwaysAllowBlocked reason={approval.rememberBlocked} /> : null}
      {snoozing ? (
        <div className="snooze-menu" role="group" aria-label="Snooze until">
          {snoozeChoices().map((choice) => (
            <button key={choice.label} type="button" className="chip" disabled={busy !== null}
              onClick={() => void act('snooze', () => api.snooze(item.id, choice.until), 'snoozed')}>
              {choice.label}
            </button>
          ))}
        </div>
      ) : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </form>
  );
}
