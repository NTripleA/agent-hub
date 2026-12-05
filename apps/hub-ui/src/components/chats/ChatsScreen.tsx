'use client';

/**
 * Chats (design: Chats). Left: every Claude Code and Codex session CloudCLI
 * knows, grouped by folder, with the hub's threads among them. Right: the
 * open chat, or a new one. Below 900 px it's one or the other.
 *
 * The open chat lives in the URL (`?chat=<session id>`, or `?new=1`), so a
 * reload or a shared link lands in the same place.
 */
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

import type { Agent, AttachmentRecord, CatalogResponse, ChatFolder, ChatListResponse, Selection } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { AGENT_LABEL, readRoute, writeRoute, type ChatRoute } from '@/lib/chat';
import { useHubRefresh } from '@/lib/events';
import { age } from '@/lib/time';
import { useNow, usePhoneLayout } from '@/lib/use-media';
import { Composer } from './Composer';
import { AgentGlyph } from './Timeline';
import { ThreadHeaderButtons, ThreadHeaderShell, ThreadView } from './ThreadView';

const KIND_LABEL = { repo: 'repo', folder: 'folder', loose: 'loose' } as const;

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

  if (phone === null) {
    return null;
  }

  const showList = phone ? !route.chat && !route.isNew : listOpen;
  const showMain = !phone || Boolean(route.chat) || route.isNew;
  const knownFolders = (list?.folders ?? []).filter((folder): folder is ChatFolder & { folder: string } => folder.folder !== null && !folder.missing);

  return (
    <main className={`chats${showList && showMain ? '' : ' single'}`}>
      {showList ? (
        <section aria-label="Chat folders" className="chat-list">
          {phone ? <div className="phone-head"><h1>Chats</h1></div> : null}
          <div className="chat-search">
            <label htmlFor="chat-search" className="visually-hidden">Search chats</label>
            <input id="chat-search" className="input input-wide" placeholder="Search chats" value={query} onChange={(event) => setQuery(event.target.value)} />
            <button type="button" className="btn btn-primary btn-small" onClick={() => go({ chat: null, isNew: true, folder: null })}>New chat</button>
          </div>
          <div className="chat-intro">
            <div>Claude Code and Codex sessions on this Mac, grouped by the folder each one ran in.</div>
            <div className="chat-intro-links">
              <button type="button" className="link-btn" onClick={() => setVersion((value) => value + 1)}>Rescan</button>
              <Link href="/settings/#chat-folders">Choose folders</Link>
            </div>
          </div>
          {listError ? <p className="form-error" role="alert">{listError}</p> : null}
          {list && list.folders.length === 0 ? (
            <p className="empty">{debounced ? 'No chats match.' : list.importRoots.length ? 'No chats in the folders you chose.' : 'No Claude Code or Codex chats yet.'}</p>
          ) : null}
          {!list && !listError ? <p className="muted">Loading…</p> : null}
          {list?.folders.map((folder) => (
            <div key={folder.folder ?? 'loose'} className="folder">
              <div className="folder-head" title={folder.folder ?? undefined}>
                <span>{folder.name}{folder.missing ? <span className="muted"> (folder gone)</span> : null}</span>
                <span>{KIND_LABEL[folder.kind]}</span>
              </div>
              {folder.chats.map((chat) => {
                const current = route.chat === chat.sessionId;
                return (
                  <a key={chat.sessionId} href={`?chat=${encodeURIComponent(chat.sessionId)}`} className="chat-row" aria-current={current ? 'true' : undefined}
                    onClick={(event) => {
                      event.preventDefault();
                      go({ chat: chat.sessionId, isNew: false, folder: null });
                    }}>
                    <span className={`chat-dot${chat.needsYou ? ' needs' : chat.running ? ' running' : ''}`}
                      aria-label={chat.needsYou ? `${chat.needsYou} waiting for you` : chat.running ? 'working' : undefined} role={chat.needsYou || chat.running ? 'img' : undefined} />
                    <span className="chat-title">{chat.title}</span>
                    <span className="chat-meta"><AgentGlyph agent={chat.agent} />{chat.agent === 'claude' ? 'Claude' : 'Codex'}<span className="muted"> · {age(chat.lastActivity, now)}</span></span>
                  </a>
                );
              })}
            </div>
          ))}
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
  const [choice, setChoice] = useState<string>(initialFolder ?? folders[0]?.folder ?? NO_FOLDER);
  const [other, setOther] = useState('');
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
              <option value={NO_FOLDER}>No folder: a new folder just for this chat</option>
              <option value={OTHER}>Another folder…</option>
            </select>
            {choice === OTHER ? (
              <>
                <label htmlFor="new-folder-path" className="visually-hidden">Folder path</label>
                <input id="new-folder-path" className="input input-wide mono" placeholder="~/Projects/site" value={other} onChange={(event) => setOther(event.target.value)} />
              </>
            ) : null}
            <span className="hint">
              The agent works in this folder. {agent === 'claude' ? 'For Claude Code the hub adds a .mcp.json there (kept out of git) so it can file reviews and questions; a folder that already has one is left alone. ' : ''}
              Permission prompts go to your Inbox and phone.
            </span>
          </div>
        </div>
      </div>
      <div className="thread-foot">
        <Composer catalog={catalog} agent={agent} selection={selection} existing={false} running={false} canStop={false} tokens={null}
          supportsClear={false} blocked={null} onSend={start} onStop={async () => undefined} onClear={null} onSchedule={null}
          onSelection={(nextAgent, next) => {
            setAgent(nextAgent);
            setSelection(next);
          }} />
      </div>
    </section>
  );
}
