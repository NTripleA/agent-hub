'use client';

/**
 * One chat (design: Chats, right side). History comes from CloudCLI through
 * hub-helper, newest page first; live events of the current run come over
 * the events socket and stay on screen until history has caught up (it lags
 * a few seconds after a run, API-SPIKE section 2).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { Agent, AttachmentRecord, CatalogResponse, ChatMessage, ChatView, Delivery, HandoffView, Selection } from '@contract';
import { api, ApiFailure, errorMessage } from '@/lib/api';
import { AGENT_LABEL, modeLabel, selectionLabel, timeLabel } from '@/lib/chat';
import { useHubRefresh, useSessionEvents } from '@/lib/events';
import { Icon } from '../Icons';
import { Composer } from './Composer';
import { Markdown } from './Markdown';
import { AgentGlyph, Timeline } from './Timeline';

const PAGE = 60;

type Page = { messages: ChatMessage[]; offset: number; hasMore: boolean };

type Props = {
  sessionId: string;
  catalog: CatalogResponse | null;
  phone: boolean;
  listOpen: boolean;
  onToggleList: () => void;
  onBack: () => void;
  onOpenChat: (sessionId: string) => void;
  /** `panel`: the Board's orchestrator chat, with a small header and no agent switch. */
  variant?: 'page' | 'panel';
  panelTitle?: string;
  panelActions?: ReactNode;
};

type Latest = ReadonlyArray<readonly [string, { messages: ChatMessage[]; hasMore: boolean }]>;

/** The newest page of each session. */
async function fetchLatest(ids: string[]): Promise<Latest> {
  return Promise.all(ids.map(async (id) => [id, await api.history(id, PAGE, 0)] as const));
}

/** Newest pages replace what they cover; older pages already loaded stay. */
function mergeLatest(current: Record<string, Page>, results: Latest): Record<string, Page> {
  const next = { ...current };
  for (const [id, page] of results) {
    const older = current[id];
    const known = new Set(page.messages.map((message) => message.id));
    next[id] = {
      messages: [...(older?.messages.filter((message) => !known.has(message.id)) ?? []), ...page.messages],
      offset: Math.max(older?.offset ?? 0, page.messages.length),
      hasMore: older ? older.hasMore : page.hasMore,
    };
  }
  return next;
}

function displayFolder(folder: string | null): string {
  if (!folder) {
    return '';
  }
  const home = folder.match(/^\/Users\/[^/]+/)?.[0];
  return home ? `~${folder.slice(home.length)}` : folder;
}

export function ThreadView({ sessionId, catalog, phone, listOpen, onToggleList, onBack, onOpenChat, variant = 'page', panelTitle, panelActions }: Props) {
  const [view, setView] = useState<ChatView | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [live, setLive] = useState<ChatMessage[]>([]);
  const [liveTokens, setLiveTokens] = useState<{ used: number; total: number } | null>(null);
  const [localSelection, setLocalSelection] = useState<Selection | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    api.chat(sessionId, controller.signal).then((next) => {
      setView(next);
      setViewError(null);
    }, (error: unknown) => {
      if (!controller.signal.aborted) {
        setViewError(errorMessage(error));
      }
    });
    return () => controller.abort();
  }, [sessionId, version]);

  useHubRefresh(refresh, 150, ['thread.changed', 'approval.changed', 'inbox.changed', 'handoff.changed', 'reconnected']);

  const sessionIds = useMemo(() => view?.thread?.sessions.map((session) => session.sessionId) ?? (view ? [view.sessionId] : []), [view]);
  const sessionKey = sessionIds.join(',');

  useEffect(() => {
    if (!sessionKey) {
      return undefined;
    }
    let current = true;
    fetchLatest(sessionKey.split(',')).then((results) => {
      if (current) {
        setPages((pagesNow) => mergeLatest(pagesNow, results));
      }
    }, (error: unknown) => {
      if (current) {
        setViewError(errorMessage(error));
      }
    });
    return () => {
      current = false;
    };
  }, [sessionKey]);

  // Live events; a finished run is refetched until history has it, then its live copy goes.
  const liveRef = useRef(live);
  useEffect(() => {
    liveRef.current = live;
  });
  const pendingRefetch = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const catchUpRef = useRef<(id: string, attempt?: number) => void>(() => undefined);
  useEffect(() => {
    catchUpRef.current = (id: string, attempt = 0) => {
      const previous = pendingRefetch.current.get(id);
      if (previous) {
        clearTimeout(previous);
      }
      const timer = setTimeout(() => {
        pendingRefetch.current.delete(id);
        fetchLatest([id]).then((results) => {
          setPages((pagesNow) => mergeLatest(pagesNow, results));
          const page = results[0]?.[1] ?? null;
          const first = liveRef.current.find((message) => message.sessionId === id)?.timestamp ?? '';
          const caughtUp = page?.messages.some((message) => message.role === 'assistant' && message.timestamp >= first) ?? false;
          if (caughtUp || attempt >= 2) {
            setLive((current) => current.filter((message) => message.sessionId !== id));
          } else {
            catchUpRef.current(id, attempt + 1);
          }
          refresh();
        }, () => undefined);
      }, attempt === 0 ? 1500 : attempt === 1 ? 4000 : 8000);
      pendingRefetch.current.set(id, timer);
    };
  }, [refresh]);
  const catchUp = useCallback((id: string) => catchUpRef.current(id), []);

  useEffect(() => () => {
    for (const timer of pendingRefetch.current.values()) {
      clearTimeout(timer);
    }
  }, []);

  useSessionEvents(sessionIds, (id, event) => {
    if (event.kind === 'status') {
      if (event.tokenBudget?.used !== undefined && event.tokenBudget.total !== undefined) {
        setLiveTokens({ used: event.tokenBudget.used, total: event.tokenBudget.total });
      }
      return;
    }
    setLive((current) => (current.some((message) => message.id === event.id) ? current : [...current, event]));
    if (event.kind === 'complete') {
      setView((current) => (current ? { ...current, run: { running: false, background: false, canInterrupt: false } } : current));
      catchUp(id);
    } else if (event.kind === 'permission_request' || event.kind === 'permission_resolved' || event.kind === 'permission_cancelled') {
      refresh();
    } else {
      setView((current) => (current && !current.run.running ? { ...current, run: { ...current.run, running: true, canInterrupt: true } } : current));
    }
  });

  const messages = useMemo(() => {
    const history = Object.values(pages).flatMap((page) => page.messages);
    const ids = new Set(history.map((message) => message.id));
    return [...history, ...live.filter((message) => !ids.has(message.id))].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }, [pages, live]);

  // Follow the conversation while you're at the bottom; leave you alone when you've scrolled up to read.
  useEffect(() => {
    const element = scroller.current;
    if (element && stick.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages, view]);

  const loadEarlier = async () => {
    const candidates = Object.entries(pages).filter(([, page]) => page.hasMore);
    if (candidates.length === 0) {
      return;
    }
    // Fill backwards in time: the session whose oldest loaded message is the newest goes first.
    const [id, page] = candidates.sort((a, b) => (b[1].messages[0]?.timestamp ?? '').localeCompare(a[1].messages[0]?.timestamp ?? ''))[0]!;
    setLoadingEarlier(true);
    const element = scroller.current;
    const before = element ? element.scrollHeight - element.scrollTop : 0;
    try {
      const older = await api.history(id, PAGE, page.offset);
      stick.current = false;
      setPages((current) => {
        const existing = current[id]!;
        const known = new Set(existing.messages.map((message) => message.id));
        return { ...current, [id]: { messages: [...older.messages.filter((message) => !known.has(message.id)), ...existing.messages], offset: existing.offset + older.messages.length, hasMore: older.hasMore } };
      });
      requestAnimationFrame(() => {
        if (element) {
          element.scrollTop = element.scrollHeight - before;
        }
      });
    } catch (error) {
      setNotice(errorMessage(error));
    } finally {
      setLoadingEarlier(false);
    }
  };

  const panel = variant === 'panel';
  if (!view) {
    return (
      <section aria-label={panel ? panelTitle ?? 'Chat' : 'Thread'} className={panel ? 'thread thread-panel' : 'thread'}>
        {panel ? <PanelHeader title={panelTitle ?? 'Chat'} detail={null} actions={panelActions} /> : (
          <ThreadHeaderShell phone={phone} listOpen={listOpen} onToggleList={onToggleList} onBack={onBack} />
        )}
        <div className="thread-body">{viewError ? <p className="form-error" role="alert">{viewError}</p> : <p className="muted">Loading…</p>}</div>
      </section>
    );
  }

  const target = view.thread?.activeSessionId ?? view.sessionId;
  const selection = view.thread ? view.selection : localSelection ?? view.selection;
  const pendingHandoff = [...(view.thread?.handoffs ?? [])].reverse().find((handoff) => ['drafting', 'ready', 'failed'].includes(handoff.status)) ?? null;
  const activeSession = view.thread?.sessions.find((session) => session.sessionId === target);
  const sessionsCount = view.thread?.sessions.length ?? 1;
  // The last handoff into the session you're on: "after Claude Code (spec)", or back from the other agent.
  const previous = [...(view.thread?.handoffs ?? [])].reverse().find((handoff) => handoff.status === 'sent' && handoff.toSessionId === target) ?? null;
  const tokens = liveTokens ?? view.tokens;
  // Between the agent's text blocks (they arrive whole, not word by word), say it's still working.
  const writing = view.run.running && !view.run.background && (() => {
    const last = live.filter((message) => message.sessionId === target).at(-1);
    return !last || !(last.kind === 'text' && last.role !== 'user');
  })();
  const entry = catalog?.agents.find((candidate) => candidate.agent === view.agent);
  const blocked = pendingHandoff
    ? pendingHandoff.status === 'drafting' ? `${AGENT_LABEL[view.agent]} is writing the handoff summary…` : 'Send or discard the handoff first.'
    : view.run.running && !view.run.canInterrupt ? 'This session is running in a terminal; answer it there.' : null;

  const send = async (content: string, attachments: AttachmentRecord[]): Promise<boolean> => {
    // `queue`: if the agent turns out to be working, hub-helper puts this into Claude's turn or queues it for the run's
    // end instead of refusing. It decides from CloudCLI's own run state, so a view that's a moment behind doesn't matter.
    const attempt = async (force: boolean) => api.send(target, { content, attachments, force, queue: true, ...(view.thread ? {} : { selection }) });
    let delivery: Delivery = 'sent';
    try {
      delivery = (await attempt(false)).delivery;
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.code === 'BACKGROUND_WORK') {
        if (!window.confirm(`${failure.message} Send anyway?`)) {
          return false;
        }
        delivery = (await attempt(true)).delivery;
      } else {
        throw failure;
      }
    }
    if (delivery === 'queued') {
      refresh();
      return true;
    }
    stick.current = true;
    const pictures = attachments.flatMap((file) => (file.previewUrl ? [file.previewUrl] : []));
    const others = attachments.filter((file) => !file.previewUrl);
    const echo: ChatMessage = {
      id: `local-${Date.now()}`, sessionId: target, timestamp: new Date().toISOString(), kind: 'text', role: 'user', content,
      ...(others.length ? { files: others.map((file) => ({ name: file.name, path: file.path })) } : {}),
      ...(pictures.length ? { images: pictures } : {}),
    };
    setLive((current) => [...current, echo]);
    setView((current) => (current ? { ...current, run: { running: true, background: false, canInterrupt: true } } : current));
    if (!view.thread) {
      refresh();
    }
    return true;
  };

  const onSelection = (agent: Agent, next: Selection) => {
    setNotice(null);
    // CloudCLI sets Claude's own mode when a message is sent; a running turn keeps the one it started with.
    // "Ask before acting" and "Auto · hub checks" are both answered by the hub, so moving between them is immediate.
    const hubAnswered = (mode: string) => mode === 'default' || mode === 'hub_auto';
    if (agent === view.agent && view.run.running && next.permissionMode !== selection.permissionMode
      && !(hubAnswered(next.permissionMode) && hubAnswered(selection.permissionMode))) {
      const label = (mode: string) => modeLabel(agent, mode, catalog);
      setNotice(`${label(next.permissionMode)} starts with your next message; this turn keeps running as ${label(selection.permissionMode)}.`);
    }
    if (agent !== view.agent && panel) {
      setNotice('The orchestrator stays on Claude Code. Change its model in Board settings, or here.');
    } else if (agent !== view.agent) {
      api.startHandoff(target, agent, next).then(refresh, (error: unknown) => setNotice(errorMessage(error)));
    } else if (view.thread) {
      if (agent !== view.agent) {
        return;
      }
      setView({ ...view, selection: next });
      api.setSelection(target, next).then(refresh, (error: unknown) => {
        setNotice(errorMessage(error));
        refresh();
      });
    } else {
      setLocalSelection(next);
    }
  };

  return (
    <section aria-label={panel ? panelTitle ?? 'Chat' : 'Thread'} className={panel ? 'thread thread-panel' : 'thread'}>
      {panel ? <PanelHeader title={panelTitle ?? 'Chat'} detail={selectionLabel(view.agent, selection, catalog)} actions={panelActions} /> : (
      <header className="thread-head">
        <ThreadHeaderButtons phone={phone} listOpen={listOpen} onToggleList={onToggleList} onBack={onBack} />
        <div className="thread-title">
          <h1>{view.title}</h1>
          <span className="mono muted small">{displayFolder(view.folder) || view.folderName}</span>
        </div>
        <div className="thread-now">
          <span className="now-pill"><AgentGlyph agent={view.agent} />Now on {selectionLabel(view.agent, selection, catalog)}</span>
          {sessionsCount > 1 ? (
            <span className="muted small">
              Session {activeSession?.ordinal ?? sessionsCount} of {sessionsCount}
              {previous ? ` · ${previous.direction === 'return' ? 'back from' : 'after'} ${AGENT_LABEL[previous.fromAgent]}` : ''}
            </span>
          ) : null}
        </div>
      </header>
      )}

      <div className="thread-scroll" ref={scroller} onScroll={(event) => {
        const element = event.currentTarget;
        stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
      }}>
        <div className="thread-body">
          {Object.values(pages).some((page) => page.hasMore) ? (
            <button type="button" className="link-btn earlier" disabled={loadingEarlier} onClick={() => void loadEarlier()}>
              {loadingEarlier ? 'Loading…' : 'Load earlier messages'}
            </button>
          ) : null}
          {activeSession && !activeSession.hubTools ? (
            <p className="hint">This folder has its own .mcp.json, so the hub’s review and question tools aren’t available here. Permission prompts still reach your Inbox.</p>
          ) : null}
          {messages.length === 0 && Object.keys(pages).length > 0 ? <p className="muted">No messages yet.</p> : null}
          <Timeline messages={messages} view={view} onChanged={refresh} />
          {writing ? <div className="writing" role="status"><span className="dot-pulse" aria-hidden="true" />{AGENT_LABEL[view.agent]} is working…</div> : null}
          {view.scheduled.length > 0 ? (
            <div className="scheduled">
              {view.scheduled.map((message) => (
                <div key={message.id} className="scheduled-row">
                  <span className="mono small">{message.status === 'failed' ? 'Failed' : 'Scheduled'} · {timeLabel(message.scheduledFor)}</span>
                  <span className="scheduled-text">{message.content}</span>
                  <button type="button" className="link-btn" onClick={() => api.cancelScheduled(message.id).then(refresh, (error: unknown) => setNotice(errorMessage(error)))}>
                    Cancel
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className="thread-foot">
        {pendingHandoff ? <HandoffPanel handoff={pendingHandoff} onChanged={refresh} onSent={onOpenChat} /> : null}
        {notice ? <p className="form-error" role="alert">{notice}</p> : null}
        {view.queued.length > 0 ? (
          <div className="queued" role="region" aria-label="Queued messages">
            <div className="queued-head">
              <span>{view.run.running ? `Queued · sent together when ${AGENT_LABEL[view.agent]} finishes` : 'Not sent yet · held after Stop, or while an approval waits'}</span>
              {view.run.running ? null : (
                <button type="button" className="btn btn-primary btn-small" onClick={() => api.sendQueued(target).then(refresh, (error: unknown) => setNotice(errorMessage(error)))}>
                  Send now
                </button>
              )}
            </div>
            {view.queued.map((message) => (
              <div key={message.id} className="queued-row">
                <span className="queued-text">{message.content}{message.attachments ? <span className="muted"> · {message.attachments} attached</span> : null}</span>
                <button type="button" className="link-btn" aria-label={`Remove queued message: ${message.content.slice(0, 40)}`}
                  onClick={() => api.cancelQueued(message.id).then(refresh, (error: unknown) => setNotice(errorMessage(error)))}>Remove</button>
              </div>
            ))}
          </div>
        ) : null}
        <Composer
          key={target}
          draftKey={`chat:${view.thread?.id ?? target}`}
          catalog={catalog}
          agent={view.agent}
          selection={selection}
          existing
          lockAgent={panel}
          running={view.run.running && !view.run.background}
          canStop={view.run.canInterrupt}
          tokens={tokens}
          supportsClear={Boolean(entry?.supportsClearContext)}
          blocked={blocked}
          onSend={send}
          onStop={async () => {
            await api.stop(target);
          }}
          onClear={view.agent === 'claude' && entry?.supportsClearContext ? async () => {
            await api.clearContext(target);
            catchUp(target);
          } : null}
          onSchedule={async (content, at) => {
            await api.schedule(target, content, at);
            refresh();
          }}
          onSelection={onSelection}
        />
      </div>
    </section>
  );
}

export function ThreadHeaderButtons({ phone, listOpen, onToggleList, onBack }: { phone: boolean; listOpen: boolean; onToggleList: () => void; onBack: () => void }) {
  return phone ? (
    <button type="button" className="icon-btn" aria-label="Back to chats" onClick={onBack}><Icon.Back /></button>
  ) : (
    <button type="button" className="icon-btn small" aria-label={listOpen ? 'Hide chat list' : 'Show chat list'} aria-pressed={!listOpen} onClick={onToggleList}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M9 5v14" /></svg>
    </button>
  );
}

/** The orchestrator panel's header (design: Board, left panel). */
export function PanelHeader({ title, detail, actions }: { title: string; detail: string | null; actions?: ReactNode }) {
  return (
    <header className="panel-head">
      <div className="thread-title"><h2>{title}</h2>{detail ? <span className="muted small">{detail}</span> : null}</div>
      {actions}
    </header>
  );
}

export function ThreadHeaderShell(props: { phone: boolean; listOpen: boolean; onToggleList: () => void; onBack: () => void }) {
  return <header className="thread-head"><ThreadHeaderButtons {...props} /></header>;
}

/** A switch in progress (section 5): the summary being written, ready to read and edit, or failed. */
function HandoffPanel({ handoff, onChanged, onSent }: { handoff: HandoffView; onChanged: () => void; onSent: (sessionId: string) => void }) {
  const [editing, setEditing] = useState(handoff.status === 'failed');
  const [draft, setDraft] = useState(handoff.summary);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const to = AGENT_LABEL[handoff.toAgent];
  const from = AGENT_LABEL[handoff.fromAgent];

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
    <div className="handoff" role="region" aria-label="Handoff">
      <div className="handoff-head">
        <AgentGlyph agent={handoff.toAgent} />
        {handoff.status === 'drafting'
          ? `Asking ${from} for a handoff summary for ${to}…`
          : handoff.status === 'failed'
            ? `The summary for ${to} didn’t come through`
            : `Handoff summary for ${to} · ${handoff.direction === 'forward' ? 'starts a new session' : 'resumes its earlier session'}`}
      </div>
      {handoff.status === 'failed' && handoff.error ? <p className="hint">{handoff.error} You can write the summary yourself.</p> : null}
      {handoff.status !== 'drafting' ? (
        editing ? (
          <>
            <label htmlFor="handoff-text" className="visually-hidden">Handoff summary</label>
            <textarea id="handoff-text" className="handoff-text" rows={8} value={draft} onChange={(event) => setDraft(event.target.value)}
              placeholder="Goal, Decided, Branch, Open questions, Files" />
          </>
        ) : (
          <div className="summary-box"><Markdown text={handoff.summary} /></div>
        )
      ) : null}
      <div className="buttons">
        {handoff.status === 'ready' && !editing ? (
          <>
            <button type="button" className="btn btn-primary btn-small" disabled={busy}
              onClick={() => void act(async () => onSent((await api.sendHandoff(handoff.id)).sessionId))}>
              Send to {to}
            </button>
            <button type="button" className="btn btn-secondary btn-small" disabled={busy} onClick={() => { setDraft(handoff.summary); setEditing(true); }}>Edit before sending</button>
          </>
        ) : null}
        {editing ? (
          <button type="button" className="btn btn-primary btn-small" disabled={busy || !draft.trim()}
            onClick={() => void act(async () => {
              await api.editHandoff(handoff.id, draft);
              setEditing(false);
            })}>
            Save summary
          </button>
        ) : null}
        <button type="button" className="btn btn-ghost btn-small" disabled={busy} onClick={() => void act(() => api.discardHandoff(handoff.id))}>
          {handoff.status === 'drafting' ? 'Cancel the switch' : 'Discard'}
        </button>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </div>
  );
}
