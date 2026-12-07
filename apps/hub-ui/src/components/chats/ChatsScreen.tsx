'use client';

/**
 * Chats (design: Chats). Left: every Claude Code and Codex session CloudCLI
 * knows, grouped by folder, with the hub's threads among them. Right: the
 * open chat, or a new one. Below 900 px it's one or the other.
 *
 * The open chat lives in the URL (`?chat=<session id>`, or `?new=1`), so a
 * reload or a shared link lands in the same place.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { Agent, AttachmentRecord, CatalogResponse, ChatFolder, ChatListItem, ChatListResponse, ChatSort, FolderKind, HiddenChat, Selection } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { AGENT_LABEL, readRoute, writeRoute, type ChatRoute } from '@/lib/chat';
import { useHubRefresh } from '@/lib/events';
import { age } from '@/lib/time';
import { useNow, usePhoneLayout } from '@/lib/use-media';
import { Composer } from './Composer';
import { ImportFolders } from './ImportFolders';
import { AgentGlyph } from './Timeline';
import { ThreadHeaderButtons, ThreadHeaderShell, ThreadView } from './ThreadView';

const KIND_LABEL = { repo: 'Git repository', folder: 'Folder', loose: 'No folder' } as const;

/** What kind of place a folder is, as an icon before its name: a repo, a plain folder, or "No folder". */
function FolderIcon({ kind }: { kind: FolderKind }) {
  return (
    <svg className={`folder-icon ${kind}`} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
      strokeLinejoin="round" role="img" aria-label={KIND_LABEL[kind]}>
      {kind === 'repo' ? <><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="8" r="2" /><path d="M6 7v10M18 10c0 4-6 4-11 7" /></>
        : kind === 'folder' ? <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          : <><path d="M4 13l2-8h12l2 8" /><path d="M4 13v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5h-5a3 3 0 0 1-6 0z" /></>}
    </svg>
  );
}

/** What the list shows (this device only; sort and pins are shared, on the Mac). Empty lists mean "all". */
type Filters = { agents: Agent[]; status: 'any' | 'needs' | 'working'; within: 0 | 1 | 7 | 30; kinds: FolderKind[] };
const NO_FILTERS: Filters = { agents: [], status: 'any', within: 0, kinds: [] };
const FILTERS_KEY = 'hub.chatFilters';

function loadFilters(): Filters {
  try {
    return { ...NO_FILTERS, ...(JSON.parse(localStorage.getItem(FILTERS_KEY) ?? '{}') as Partial<Filters>) };
  } catch {
    return NO_FILTERS;
  }
}

const activeFilters = (filters: Filters) => Number(filters.agents.length > 0) + Number(filters.status !== 'any') + Number(filters.within > 0)
  + Number(filters.kinds.length > 0);

function keep(chat: ChatListItem, filters: Filters, now: number): boolean {
  return (filters.agents.length === 0 || filters.agents.includes(chat.agent))
    && (filters.status === 'any' || (filters.status === 'needs' ? chat.needsYou > 0 : chat.running))
    && (filters.within === 0 || now - Date.parse(chat.lastActivity) <= filters.within * 86_400_000);
}

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

export function ChatsScreen() {
  const phone = usePhoneLayout();
  const now = useNow(30_000);
  const [route, setRoute] = useState<ChatRoute>(() => (typeof window === 'undefined' ? { chat: null, isNew: false, folder: null } : readRoute()));
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [list, setList] = useState<ChatListResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [listOpen, setListOpen] = useState(true);
  const [version, setVersion] = useState(0);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  useEffect(() => setFilters(loadFilters()), []);
  const changeFilters = useCallback((next: Filters) => {
    setFilters(next);
    localStorage.setItem(FILTERS_KEY, JSON.stringify(next));
  }, []);
  const [showHidden, setShowHidden] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const controller = new AbortController();
    api.chats(debounced, controller.signal).then((next) => {
      setList(next);
      setListError(null);
    }, (error: unknown) => {
      if (!controller.signal.aborted) {
        setListError(errorMessage(error));
      }
    });
    return () => controller.abort();
  }, [debounced, version]);

  useEffect(() => {
    const controller = new AbortController();
    api.catalog(controller.signal).then(setCatalog, () => undefined);
    return () => controller.abort();
  }, []);

  useHubRefresh(() => setVersion((value) => value + 1), 400, ['chats.changed', 'thread.changed', 'inbox.changed', 'handoff.changed', 'reconnected']);

  useEffect(() => {
    const onPop = () => setRoute(readRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // On a phone an open chat is full screen: the tab bar steps aside (the chat has a back button).
  const fullScreen = phone === true && (Boolean(route.chat) || route.isNew);
  useEffect(() => {
    document.body.toggleAttribute('data-fullscreen', fullScreen);
    return () => document.body.removeAttribute('data-fullscreen');
  }, [fullScreen]);

  const go = useCallback((next: ChatRoute) => {
    writeRoute(next, true);
    setRoute(next);
  }, []);

  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  /** Hide or delete chats from the list; leaves an open chat that went away. */
  const manage = useCallback(async (action: 'hide' | 'delete', sessionIds: string[], what: string) => {
    setActionError(null);
    if (action === 'delete' && !window.confirm(`Delete ${what}? The conversation history is removed from this Mac for good. Files in the folder aren’t touched.`)) {
      return;
    }
    try {
      await (action === 'hide' ? api.hideChats(sessionIds) : api.deleteChats(sessionIds));
      if (route.chat && sessionIds.includes(route.chat)) {
        go({ chat: null, isNew: false, folder: null });
      }
      refresh();
    } catch (failure) {
      setActionError(errorMessage(failure));
    }
  }, [go, refresh, route.chat]);

  if (phone === null) {
    return null;
  }

  const showList = phone ? !route.chat && !route.isNew : listOpen;
  const showMain = !phone || Boolean(route.chat) || route.isNew;
  // Filters apply here (sort and pins come sorted from hub-helper); folders left empty go.
  const shown = (list?.folders ?? [])
    .filter((folder) => filters.kinds.length === 0 || filters.kinds.includes(folder.kind))
    .map((folder) => ({ ...folder, chats: folder.chats.filter((chat) => keep(chat, filters, now)) }))
    .filter((folder) => folder.chats.length > 0);
  const knownFolders = (list?.folders ?? []).filter((folder): folder is ChatFolder & { folder: string } => folder.folder !== null && !folder.missing);

  return (
    <main className={`chats${showList && showMain ? '' : ' single'}`}>
      {showList ? (
        <section aria-label="Chat folders" className="chat-list">
          {phone ? <div className="phone-head"><h1>Chats</h1></div> : null}
          <div className="chat-search">
            <label htmlFor="chat-search" className="visually-hidden">Search chats</label>
            <input id="chat-search" className="input input-wide" placeholder="Search chats" value={query} onChange={(event) => setQuery(event.target.value)} />
            <button type="button" className={`tool-btn bordered tools-btn${activeFilters(filters) || list?.sort === 'az' ? ' on' : ''}`} aria-label="Sort and filter"
              title="Sort and filter" aria-expanded={toolsOpen} onClick={() => setToolsOpen(!toolsOpen)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4" /></svg>
              {activeFilters(filters) ? <span className="tools-count" aria-label={`${activeFilters(filters)} filters on`}>{activeFilters(filters)}</span> : null}
            </button>
            <button type="button" className="btn btn-primary btn-small" onClick={() => go({ chat: null, isNew: true, folder: null })}>New chat</button>
          </div>
          <div className="chat-intro">
            <div>Claude Code and Codex sessions on this Mac, grouped by the folder each one ran in.</div>
            <div className="chat-intro-links">
              <button type="button" className="link-btn" onClick={refresh}>Rescan</button>
              <button type="button" className="link-btn" aria-expanded={foldersOpen} onClick={() => setFoldersOpen(!foldersOpen)}>Choose folders</button>
              {list && (list.hiddenCount > 0 || showHidden) ? (
                <button type="button" className="link-btn" aria-pressed={showHidden} onClick={() => setShowHidden(!showHidden)}>
                  {showHidden ? 'Back to chats' : `Hidden (${list.hiddenCount})`}
                </button>
              ) : null}
            </div>
            {foldersOpen ? (
              <FolderChooser suggestions={(list?.folders ?? []).flatMap((folder) => (folder.folder ? [folder.folder] : []))}
                onChanged={refresh} onClose={() => setFoldersOpen(false)} />
            ) : null}
          </div>
          {toolsOpen ? (
            <SortFilter sort={list?.sort ?? 'recent'} filters={filters} onFilters={changeFilters} onClose={() => setToolsOpen(false)}
              onSort={(sort) => api.setChatSort(sort).then(refresh, (failure: unknown) => setActionError(errorMessage(failure)))} />
          ) : activeFilters(filters) > 0 ? (
            <div className="filters-on muted small">
              {activeFilters(filters)} filter{activeFilters(filters) === 1 ? '' : 's'} on ·{' '}
              <button type="button" className="link-btn" onClick={() => changeFilters(NO_FILTERS)}>Clear</button>
            </div>
          ) : null}
          {listError ? <p className="form-error" role="alert">{listError}</p> : null}
          {actionError ? <p className="form-error" role="alert">{actionError}</p> : null}
          {showHidden ? <HiddenList version={version} onChanged={refresh} /> : null}
          {!showHidden && list && list.folders.length === 0 ? (
            <p className="empty">{debounced ? 'No chats match.' : list.importRoots.length ? 'No chats in the folders you chose.' : 'No Claude Code or Codex chats yet.'}</p>
          ) : null}
          {!list && !listError ? <p className="muted">Loading…</p> : null}
          {!showHidden && list && list.folders.length > 0 && shown.length === 0 ? <p className="empty">No chats match these filters.</p> : null}
          {showHidden ? null : shown.map((folder) => {
            const ids = folder.chats.map((chat) => chat.sessionId);
            const count = `${ids.length} chat${ids.length === 1 ? '' : 's'}`;
            return (
              <div key={folder.folder ?? 'loose'} className="folder">
                <div className={`folder-head${folder.pinned ? ' pinned' : ''}`} title={folder.folder ?? 'Chats that didn’t run in a project folder'}>
                  <span className="folder-name">
                    <FolderIcon kind={folder.kind} />
                    <span className="folder-label">{folder.name}{folder.missing ? <span className="muted"> (folder gone)</span> : null}</span>
                  </span>
                  <span className="folder-actions">
                    <button type="button" className="icon-btn hover-only" aria-label={`New chat in ${folder.name}`} title="New chat here"
                      onClick={() => go({ chat: null, isNew: true, folder: folder.folder ?? 'none' })}>
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
                    </button>
                    <button type="button" className={`icon-btn${folder.pinned ? ' on' : ' hover-only'}`} aria-pressed={folder.pinned}
                      aria-label={folder.pinned ? `Unpin ${folder.name}` : `Pin ${folder.name} to the top`} title={folder.pinned ? 'Unpin' : 'Pin to top'}
                      onClick={() => void api.pinFolder(folder.folder, !folder.pinned).then(refresh, (failure: unknown) => setActionError(errorMessage(failure)))}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill={folder.pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                        <path d="M15 3l6 6-3 1-4 4 1 5-2 2-4-4-5 5-1-1 5-5-4-4 2-2 5 1 4-4z" />
                      </svg>
                    </button>
                    <button type="button" className="icon-btn hover-only" aria-label={`Hide all ${count} in ${folder.name}`} title={`Hide all ${count}`}
                      onClick={() => void manage('hide', ids, `all ${count} in ${folder.name}`)}>
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="4" width="18" height="5" rx="1" /><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4" />
                      </svg>
                    </button>
                    <RowMenu label={`More for the ${folder.name} folder`} items={[
                      { label: `Hide all ${count}`, run: () => void manage('hide', ids, `all ${count} in ${folder.name}`) },
                      { label: `Delete all ${count}…`, danger: true, run: () => void manage('delete', ids, `all ${count} in ${folder.name}`) },
                    ]} />
                  </span>
                </div>
                {folder.chats.map((chat) => {
                  const current = route.chat === chat.sessionId;
                  return (
                    <div key={chat.sessionId} className="chat-row-wrap">
                      <a href={`?chat=${encodeURIComponent(chat.sessionId)}`} className="chat-row" aria-current={current ? 'true' : undefined}
                        onClick={(event) => {
                          event.preventDefault();
                          go({ chat: chat.sessionId, isNew: false, folder: null });
                        }}>
                        <span className={`chat-dot${chat.needsYou ? ' needs' : chat.running ? ' running' : ''}`}
                          aria-label={chat.needsYou ? `${chat.needsYou} waiting for you` : chat.running ? 'working' : undefined} role={chat.needsYou || chat.running ? 'img' : undefined} />
                        <span className="chat-title">{chat.title}</span>
                        <span className="chat-meta"><AgentGlyph agent={chat.agent} />{chat.agent === 'claude' ? 'Claude' : 'Codex'}<span className="muted"> · {age(chat.lastActivity, now)}</span></span>
                      </a>
                      <RowMenu label={`More for ${chat.title}`} items={[
                        { label: 'Hide', run: () => void manage('hide', [chat.sessionId], `“${chat.title}”`) },
                        { label: 'Delete…', danger: true, run: () => void manage('delete', [chat.sessionId], `“${chat.title}”`) },
                      ]} />
                    </div>
                  );
                })}
              </div>
            );
          })}
        </section>
      ) : null}

      {showMain ? (
        route.chat ? (
          <ThreadView key={route.chat} sessionId={route.chat} catalog={catalog} phone={phone} listOpen={listOpen}
            onToggleList={() => setListOpen(!listOpen)}
            onBack={() => go({ chat: null, isNew: false, folder: null })}
            onOpenChat={(sessionId) => go({ chat: sessionId, isNew: false, folder: null })} />
        ) : route.isNew ? (
          <NewChat key={`new-${route.folder ?? ''}`} catalog={catalog} folders={knownFolders} initialFolder={route.folder} phone={phone} listOpen={listOpen}
            onToggleList={() => setListOpen(!listOpen)}
            onBack={() => go({ chat: null, isNew: false, folder: null })}
            onStarted={(sessionId) => {
              setVersion((value) => value + 1);
              go({ chat: sessionId, isNew: false, folder: null });
            }} />
        ) : (
          <section aria-label="Thread" className="thread">
            <ThreadHeaderShell phone={phone} listOpen={listOpen} onToggleList={() => setListOpen(!listOpen)} onBack={() => undefined} />
            <div className="thread-body empty">Pick a chat on the left, or start a new one.</div>
          </section>
        )
      ) : null}
    </main>
  );
}

/** Sort (shared with your other devices) and filters (this device), in one panel under the search box. */
function SortFilter({ sort, filters, onSort, onFilters, onClose }: {
  sort: ChatSort; filters: Filters; onSort: (sort: ChatSort) => void; onFilters: (filters: Filters) => void; onClose: () => void;
}) {
  const chip = (label: string, pressed: boolean, onClick: () => void) => (
    <button key={label} type="button" className="chip" aria-pressed={pressed} onClick={onClick}>{label}</button>
  );
  return (
    <div className="sort-filter" role="group" aria-label="Sort and filter chats">
      <div className="sf-row"><span className="label">Sort</span><div className="chips">
        {chip('Recent activity', sort === 'recent', () => onSort('recent'))}{chip('A–Z', sort === 'az', () => onSort('az'))}
      </div></div>
      <div className="sf-row"><span className="label">Agent</span><div className="chips">
        {chip('Claude', filters.agents.includes('claude'), () => onFilters({ ...filters, agents: toggle(filters.agents, 'claude' as Agent) }))}
        {chip('Codex', filters.agents.includes('codex'), () => onFilters({ ...filters, agents: toggle(filters.agents, 'codex' as Agent) }))}
      </div></div>
      <div className="sf-row"><span className="label">Status</span><div className="chips">
        {chip('Any', filters.status === 'any', () => onFilters({ ...filters, status: 'any' }))}
        {chip('Needs you', filters.status === 'needs', () => onFilters({ ...filters, status: 'needs' }))}
        {chip('Working', filters.status === 'working', () => onFilters({ ...filters, status: 'working' }))}
      </div></div>
      <div className="sf-row"><span className="label">Last active</span><div className="chips">
        {([[0, 'Any time'], [1, 'Today'], [7, '7 days'], [30, '30 days']] as const).map(([days, label]) =>
          chip(label, filters.within === days, () => onFilters({ ...filters, within: days })))}
      </div></div>
      <div className="sf-row"><span className="label">Folder</span><div className="chips">
        {([['repo', 'Repos'], ['folder', 'Folders'], ['loose', 'No folder']] as const).map(([kind, label]) =>
          chip(label, filters.kinds.includes(kind), () => onFilters({ ...filters, kinds: toggle(filters.kinds, kind as FolderKind) })))}
      </div></div>
      <div className="sf-foot">
        <span className="hint">Pin a folder from its ⋯ menu. Sort and pins are the same on every device; filters are just this one.</span>
        <div className="buttons">
          {activeFilters(filters) ? <button type="button" className="link-btn" onClick={() => onFilters(NO_FILTERS)}>Clear filters</button> : null}
          <button type="button" className="link-btn" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}

/** A "⋯" button with a small menu: hide and delete for a chat or a folder. */
function RowMenu({ label, items }: { label: string; items: Array<{ label: string; danger?: boolean; run: () => void }> }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !box.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="row-menu" ref={box}>
      <button type="button" className="row-menu-btn" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></svg>
      </button>
      {open ? (
        <div role="menu" className="row-menu-list">
          {items.map((item) => (
            <button key={item.label} type="button" role="menuitem" className={item.danger ? 'danger' : undefined}
              onClick={() => { setOpen(false); item.run(); }}>{item.label}</button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** "Choose folders", right in the sidebar: the same setting as in Settings. */
function FolderChooser({ suggestions, onChanged, onClose }: { suggestions: string[]; onChanged: () => void; onClose: () => void }) {
  const [roots, setRoots] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.settings().then((settings) => setRoots(settings.chatImportRoots), (failure: unknown) => setError(errorMessage(failure)));
  }, []);
  const save = async (next: string[]) => {
    setBusy(true);
    setError(null);
    try {
      setRoots((await api.updateSettings({ chatImportRoots: next })).chatImportRoots);
      onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="folder-chooser" role="group" aria-label="Chat import folders">
      <span className="hint">List chats from these folders and everything inside them. With none, every folder shows. Chats you started in the hub always show.</span>
      {roots ? <ImportFolders roots={roots} suggestions={suggestions} busy={busy} onChange={(next) => void save(next)} /> : error ? null : <p className="muted small">Loading…</p>}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <button type="button" className="link-btn" onClick={onClose}>Done</button>
    </div>
  );
}

/** Hidden chats: bring one back, or delete it for good. */
function HiddenList({ version, onChanged }: { version: number; onChanged: () => void }) {
  const [chats, setChats] = useState<HiddenChat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api.hiddenChats(controller.signal).then((next) => setChats(next.chats), (failure: unknown) => {
      if (!controller.signal.aborted) {
        setError(errorMessage(failure));
      }
    });
    return () => controller.abort();
  }, [version]);
  const act = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
      onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };
  return (
    <div className="folder" aria-label="Hidden chats" role="region">
      <div className="folder-head"><span>Hidden chats</span><span>{chats ? chats.length : ''}</span></div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {!chats && !error ? <p className="muted small">Loading…</p> : null}
      {chats?.length === 0 ? <p className="muted small">Nothing hidden.</p> : null}
      {chats?.map((chat) => (
        <div key={chat.sessionId} className="hidden-row">
          <span className="chat-title">{chat.title}<span className="muted small"> · {chat.folderName} · {chat.agent === 'claude' ? 'Claude' : 'Codex'}</span></span>
          <button type="button" className="btn btn-secondary btn-small" onClick={() => void act(() => api.unhideChats([chat.sessionId]))}>Unhide</button>
          <button type="button" className="btn btn-ghost btn-small danger-text"
            onClick={() => {
              if (window.confirm(`Delete “${chat.title}”? The conversation history is removed from this Mac for good. Files in the folder aren’t touched.`)) {
                void act(() => api.deleteChats([chat.sessionId]));
              }
            }}>Delete</button>
        </div>
      ))}
    </div>
  );
}

const NO_FOLDER = '\u0000none';
const OTHER = '\u0000other';

function NewChat({ catalog, folders, initialFolder, phone, listOpen, onToggleList, onBack, onStarted }: {
  catalog: CatalogResponse | null;
  folders: Array<ChatFolder & { folder: string }>;
  initialFolder: string | null;
  phone: boolean;
  listOpen: boolean;
  onToggleList: () => void;
  onBack: () => void;
  onStarted: (sessionId: string) => void;
}) {
  // `none` is "No folder"; a folder the list doesn't offer goes into "Another folder…".
  const listed = initialFolder !== null && folders.some((option) => option.folder === initialFolder);
  const [choice, setChoice] = useState<string>(initialFolder === 'none' ? NO_FOLDER : listed ? initialFolder! : initialFolder ? OTHER : folders[0]?.folder ?? NO_FOLDER);
  const [other, setOther] = useState(initialFolder && initialFolder !== 'none' && !listed ? initialFolder : '');
  const [agent, setAgent] = useState<Agent>('claude');
  const [selection, setSelection] = useState<Selection>({ model: null, effort: null, permissionMode: 'default' });

  const folder = choice === NO_FOLDER ? null : choice === OTHER ? other.trim() : choice;

  const start = async (content: string, attachments: AttachmentRecord[]) => {
    if (folder === '') {
      throw new Error('Type the folder’s path, like ~/Projects/site.');
    }
    const started = await api.newChat({
      folder, agent, message: content, attachments,
      ...(selection.model ? { model: selection.model } : {}), ...(selection.effort ? { effort: selection.effort } : {}),
      permissionMode: selection.permissionMode,
    });
    onStarted(started.cloudcliSessionId);
    return true;
  };

  return (
    <section aria-label="New chat" className="thread">
      <header className="thread-head">
        <ThreadHeaderButtons phone={phone} listOpen={listOpen} onToggleList={onToggleList} onBack={onBack} />
        <div className="thread-title"><h1>New chat</h1><span className="muted small">with {AGENT_LABEL[agent]}</span></div>
      </header>
      <div className="thread-scroll">
        <div className="thread-body new-chat">
          <div className="field">
            <label htmlFor="new-folder" className="label">Folder</label>
            <select id="new-folder" className="input input-wide" value={choice} onChange={(event) => setChoice(event.target.value)}>
              {folders.map((option) => <option key={option.folder} value={option.folder}>{option.name} ({option.folder})</option>)}
              <option value={NO_FOLDER}>No folder (for one-off chats)</option>
              <option value={OTHER}>Another folder…</option>
            </select>
            {choice === OTHER ? (
              <>
                <label htmlFor="new-folder-path" className="visually-hidden">Folder path</label>
                <input id="new-folder-path" className="input input-wide mono" placeholder="~/Projects/site" value={other} onChange={(event) => setOther(event.target.value)} />
              </>
            ) : null}
            {choice === NO_FOLDER ? (
              <span className="hint">
                The chat is listed under <strong>No folder</strong>. Nothing is added to your projects: the agent still needs somewhere to work, so the hub
                gives the chat an empty scratch folder of its own, out of the way in <span className="mono">~/.agent-hub/loose</span>.
              </span>
            ) : (
              <span className="hint">
                The agent works in this folder. {agent === 'claude' ? 'For Claude Code the hub adds a .mcp.json there (kept out of git) so it can file reviews and questions; a folder that already has one is left alone. ' : ''}
                Permission prompts go to your Inbox and phone.
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="thread-foot">
        <Composer draftKey="new-chat" catalog={catalog} agent={agent} selection={selection} existing={false} running={false} canStop={false} tokens={null}
          supportsClear={false} blocked={null} onSend={start} onStop={async () => undefined} onClear={null} onSchedule={null}
          onSelection={(nextAgent, next) => {
            setAgent(nextAgent);
            setSelection(next);
          }} />
      </div>
    </section>
  );
}
