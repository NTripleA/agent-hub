'use client';

/**
 * Dot (design: Main). Dot's chat on the left; "Dot's work" on the right:
 * what needs you, what's working, reminders, and what got done today. On a
 * phone the chat fills the screen and the work panel opens over it.
 */
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

import type { AttachmentRecord, CatalogResponse, DotView, Repeat } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { elapsed } from '@/lib/board';
import { timeLabel } from '@/lib/chat';
import { useHubRefresh } from '@/lib/events';
import { age } from '@/lib/time';
import { useNow, usePhoneLayout } from '@/lib/use-media';
import { Composer } from '../chats/Composer';
import { PanelHeader, ThreadView } from '../chats/ThreadView';

function localInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function DotScreen() {
  const phone = usePhoneLayout();
  const now = useNow(30_000);
  const [view, setView] = useState<DotView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [version, setVersion] = useState(0);
  const [workOpen, setWorkOpen] = useState(false);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    api.dot(controller.signal).then((next) => {
      setView(next);
      setError(null);
    }, (failure: unknown) => {
      if (!controller.signal.aborted) {
        setError(errorMessage(failure));
      }
    });
    return () => controller.abort();
  }, [version]);

  useEffect(() => {
    const controller = new AbortController();
    api.catalog(controller.signal).then(setCatalog, () => undefined);
    return () => controller.abort();
  }, []);

  useHubRefresh(refresh, 300, ['dot.changed', 'inbox.changed', 'board.changed', 'card.changed', 'thread.changed', 'reconnected']);

  useEffect(() => {
    document.body.toggleAttribute('data-fullscreen', phone === true && workOpen);
    return () => document.body.removeAttribute('data-fullscreen');
  }, [phone, workOpen]);

  if (phone === null) {
    return null;
  }
  if (!view) {
    return <main className="page">{error ? <p className="form-error" role="alert">{error}</p> : <p className="muted">Loading…</p>}</main>;
  }

  const model = view.settings.model ?? 'default model';
  const header = (
    <PanelHeader title="Dot" detail={`${view.statusLine} · Claude Code · ${model}`}
      actions={phone ? <button type="button" className="btn btn-secondary btn-small" onClick={() => setWorkOpen(true)}>Dot’s work</button> : null} />
  );

  const chat = view.sessionId ? (
    <ThreadView key={view.sessionId} sessionId={view.sessionId} catalog={catalog} phone={phone} listOpen onToggleList={() => undefined} onBack={() => undefined}
      onOpenChat={() => undefined} variant="panel" panelTitle="Dot"
      panelActions={phone ? <button type="button" className="btn btn-secondary btn-small" onClick={() => setWorkOpen(true)}>Dot’s work</button> : null} />
  ) : (
    <DotStart header={header} catalog={catalog} onStarted={refresh} />
  );

  const work = <DotWork view={view} now={now} onChanged={refresh} onClose={phone ? () => setWorkOpen(false) : null} />;

  return (
    <main className={`dot${phone ? ' dot-phone' : ''}`}>
      {phone && workOpen ? work : (
        <>
          <section aria-label="Dot chat" className="dot-chat">
            {view.sessionId ? <div className="dot-status muted small" data-testid="dot-status">{view.statusLine}</div> : null}
            {chat}
          </section>
          {!phone ? work : null}
        </>
      )}
    </main>
  );
}

function DotStart({ header, catalog, onStarted }: { header: React.ReactNode; catalog: CatalogResponse | null; onStarted: () => void }) {
  const send = async (content: string, attachments: AttachmentRecord[]) => {
    await api.messageDot(content, attachments);
    onStarted();
    return true;
  };
  return (
    <section aria-label="Dot" className="thread thread-panel">
      {header}
      <div className="thread-scroll">
        <div className="thread-body">
          <p className="muted">
            Dot keeps an eye on your boards and inbox, sets reminders, and can send you a short summary each morning. It keeps its notes as files
            in its own folder, so it remembers between conversations. Say hello, or ask what needs you.
          </p>
        </div>
      </div>
      <div className="thread-foot">
        <Composer catalog={catalog} agent="claude" selection={{ model: null, effort: null, permissionMode: 'default' }} existing lockAgent running={false} canStop={false}
          tokens={null} supportsClear={false} blocked={null} onSend={send} onStop={async () => undefined} onClear={null} onSchedule={null} onSelection={() => undefined} />
      </div>
    </section>
  );
}

function DotWork({ view, now, onChanged, onClose }: { view: DotView; now: number; onChanged: () => void; onClose: (() => void) | null }) {
  const [showDone, setShowDone] = useState(false);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [when, setWhen] = useState(() => localInput(new Date(Date.now() + 3_600_000)));
  const [repeat, setRepeat] = useState<Repeat | ''>('');
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    setError(null);
    try {
      await api.addReminder(text, new Date(when), repeat || null);
      setText('');
      setAdding(false);
      onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };

  return (
    <aside aria-label="Dot's work" className="dot-work">
      <header className="dot-work-head">
        <h2>Dot’s work</h2>
        {onClose ? <button type="button" className="btn btn-secondary btn-small" onClick={onClose}>Back to Dot</button> : null}
      </header>

      <section aria-labelledby="dw-needs" className="dw-section">
        <h3 id="dw-needs">Needs you · {view.needsYou.length}</h3>
        {view.needsYou.length === 0 ? <p className="muted small">Nothing right now.</p> : null}
        {view.needsYou.map((item) => (
          <Link key={item.id} href={`/inbox/?item=${encodeURIComponent(item.id)}`} className="dw-row">
            <span className="dw-title">{item.title}</span>
            <span className="muted small">
              {item.subtitle ? `${item.subtitle} · ` : ''}{item.status === 'snoozed' && item.snoozedUntil ? `snoozed until ${timeLabel(item.snoozedUntil)}` : age(item.createdAt, now)}
            </span>
          </Link>
        ))}
      </section>

      <section aria-labelledby="dw-working" className="dw-section">
        <h3 id="dw-working">Working · {view.working.length}</h3>
        {view.working.length === 0 ? <p className="muted small">No workers running.</p> : null}
        {view.working.map((card) => (
          <Link key={card.cardId} href={`/board/?board=${encodeURIComponent(card.boardId)}&card=${encodeURIComponent(card.cardId)}`} className="dw-row">
            <span className="dw-title"><span className="mono muted">{card.key}</span> {card.title}</span>
            <span className="muted small">{card.agent === 'codex' ? 'Codex' : 'Claude'} · {elapsed(card.stageStartedAt, now)}</span>
          </Link>
        ))}
      </section>

      <section aria-labelledby="dw-scheduled" className="dw-section">
        <h3 id="dw-scheduled">Scheduled</h3>
        {view.scheduled.length === 0 && !adding ? <p className="muted small">No reminders. Ask Dot, or add one.</p> : null}
        {view.scheduled.map((reminder) => (
          <div key={reminder.id} className="dw-row dw-reminder">
            <span className="dw-title">{reminder.text}</span>
            <span className="muted small">
              {timeLabel(reminder.dueAt)}{reminder.repeat ? ` · ${reminder.repeat}` : ''}{reminder.deferredByQuietHours ? ' · after quiet hours' : ''}
            </span>
            <button type="button" className="link-btn" aria-label={`Cancel ${reminder.text}`}
              onClick={() => api.cancelReminder(reminder.id).then(onChanged, (failure: unknown) => setError(errorMessage(failure)))}>Cancel</button>
          </div>
        ))}
        {adding ? (
          <form className="dw-add" onSubmit={(event) => { event.preventDefault(); void add(); }}>
            <label htmlFor="rem-text" className="visually-hidden">Remind me to</label>
            <input id="rem-text" className="input input-wide" placeholder="Remind me to…" value={text} onChange={(event) => setText(event.target.value)} />
            <div className="field-row">
              <label htmlFor="rem-when" className="visually-hidden">When</label>
              <input id="rem-when" type="datetime-local" className="input input-wide" value={when} onChange={(event) => setWhen(event.target.value)} />
              <label htmlFor="rem-repeat" className="visually-hidden">Repeat</label>
              <select id="rem-repeat" className="input" value={repeat} onChange={(event) => setRepeat(event.target.value as Repeat | '')}>
                <option value="">once</option><option value="daily">daily</option><option value="weekdays">weekdays</option><option value="weekly">weekly</option><option value="monthly">monthly</option>
              </select>
            </div>
            <div className="buttons">
              <button type="submit" className="btn btn-primary btn-small" disabled={!text.trim()}>Add reminder</button>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => setAdding(false)}>Cancel</button>
            </div>
          </form>
        ) : <button type="button" className="link-btn" onClick={() => setAdding(true)}>+ Add a reminder</button>}
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </section>

      <section aria-labelledby="dw-done" className="dw-section">
        <h3 id="dw-done">
          Done today · {view.doneToday.length}
          {view.doneToday.length > 0 ? <> · <button type="button" className="link-btn" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>{showDone ? 'hide' : 'show'}</button></> : null}
        </h3>
        {showDone ? view.doneToday.map((entry) => (
          <div key={`${entry.kind}-${entry.id}`} className="dw-row">
            <span className="dw-title">{entry.title}</span>
            <span className="muted small">{entry.kind === 'card' ? 'card done' : entry.kind === 'item' ? 'answered' : 'reminder'} · {timeLabel(entry.at)}</span>
          </div>
        )) : null}
      </section>

      <p className="hint">
        Quiet hours {view.settings.quietStart && view.settings.quietEnd ? `${view.settings.quietStart}–${view.settings.quietEnd}` : 'off'} ·{' '}
        <Link href="/settings/#dot">Dot settings</Link>
      </p>
    </aside>
  );
}
