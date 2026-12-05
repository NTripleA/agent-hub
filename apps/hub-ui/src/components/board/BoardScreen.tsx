'use client';

/**
 * Board (design: Board). Left: the orchestrator's chat. Right: five columns,
 * Draft, Ready, Picked up, Needs you, Done. Dragging a card to Ready hands it
 * to the dispatcher; only the hub moves cards into Picked up. On a phone the
 * columns become tabs and the orchestrator opens full screen.
 *
 * State in the URL: `?board=<id>`, `&card=<id|new>`, `&settings=1`.
 */
import { useCallback, useEffect, useState } from 'react';

import type { AttachmentRecord, BoardResponse, BoardSummary, CardColumn, CatalogResponse } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { COLUMNS, positionBefore, readBoardRoute, writeBoardRoute, type BoardRoute } from '@/lib/board';
import { useHubRefresh } from '@/lib/events';
import { useNow, usePhoneLayout } from '@/lib/use-media';
import { Composer } from '../chats/Composer';
import { PanelHeader, ThreadView } from '../chats/ThreadView';
import { BoardSettings } from './BoardSettings';
import { CardDrawer } from './CardDrawer';
import { CardTile } from './CardTile';

export function BoardScreen() {
  const phone = usePhoneLayout();
  const now = useNow(30_000);
  const [route, setRoute] = useState<BoardRoute>(() => (typeof window === 'undefined' ? { board: null, card: null, settings: false } : readBoardRoute()));
  const [boards, setBoards] = useState<BoardSummary[] | null>(null);
  const [data, setData] = useState<BoardResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [version, setVersion] = useState(0);
  const [chatOpen, setChatOpen] = useState(true);
  const [phoneColumn, setPhoneColumn] = useState<CardColumn>('picked_up');
  const [phoneChat, setPhoneChat] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    api.boards(controller.signal).then(setBoards, (failure: unknown) => {
      if (!controller.signal.aborted) {
        setError(errorMessage(failure));
      }
    });
    return () => controller.abort();
  }, [version]);

  const boardId = route.board ?? boards?.[0]?.id ?? null;

  useEffect(() => {
    if (!boardId) {
      return undefined;
    }
    const controller = new AbortController();
    api.board(boardId, controller.signal).then((next) => {
      setData(next);
      setError(null);
    }, (failure: unknown) => {
      if (!controller.signal.aborted) {
        setError(errorMessage(failure));
      }
    });
    return () => controller.abort();
  }, [boardId, version]);

  useEffect(() => {
    const controller = new AbortController();
    api.catalog(controller.signal).then(setCatalog, () => undefined);
    return () => controller.abort();
  }, []);

  useHubRefresh(refresh, 250, ['board.changed', 'card.changed', 'inbox.changed', 'thread.changed', 'reconnected']);

  useEffect(() => {
    const onPop = () => setRoute(readBoardRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // The phone's orchestrator is full screen: the tab bar steps aside.
  const fullScreen = phone === true && phoneChat;
  useEffect(() => {
    document.body.toggleAttribute('data-fullscreen', fullScreen);
    return () => document.body.removeAttribute('data-fullscreen');
  }, [fullScreen]);

  const go = (next: Partial<BoardRoute>, push = true) => {
    const merged = { ...route, ...next };
    writeBoardRoute(merged, push);
    setRoute(merged);
  };

  if (phone === null) {
    return null;
  }
  if (boards && boards.length === 0) {
    return <NewBoard onCreated={(id) => { refresh(); go({ board: id }); }} />;
  }
  if (!data || data.board.id !== boardId) {
    return <main className="page">{error ? <p className="form-error" role="alert">{error}</p> : <p className="muted">Loading…</p>}</main>;
  }

  const { board, cards } = data;
  const byColumn = (column: CardColumn) => cards.filter((card) => card.column === column).sort((a, b) => a.position - b.position);
  const openCard = route.card && route.card !== 'new' ? cards.find((card) => card.id === route.card) ?? null : null;

  const drop = async (column: CardColumn, beforeId: string | null) => {
    const cardId = dragging;
    setDragging(null);
    const card = cards.find((candidate) => candidate.id === cardId);
    if (!card) {
      return;
    }
    if (column === 'picked_up') {
      setNotice('Cards are picked up by the hub: drop it on Ready.');
      return;
    }
    const target = byColumn(column).filter((other) => other.id !== card.id);
    const position = positionBefore(target, beforeId);
    if (card.column === column && (beforeId === card.id)) {
      return;
    }
    setNotice(null);
    // Show it at once; the server's answer (or its refusal) settles it.
    setData({ ...data, cards: cards.map((other) => (other.id === card.id ? { ...other, column, position } : other)) });
    try {
      await api.updateCard(card.id, card.column === column ? { position } : { column, position });
    } catch (failure) {
      setNotice(errorMessage(failure));
    }
    refresh();
  };

  const orchestrator = board.orchestratorSessionId ? (
    <ThreadView key={board.orchestratorSessionId} sessionId={board.orchestratorSessionId} catalog={catalog} phone={phone} listOpen onToggleList={() => undefined}
      onBack={() => setPhoneChat(false)} onOpenChat={() => undefined} variant="panel" panelTitle="Orchestrator"
      panelActions={phone ? <button type="button" className="btn btn-ghost btn-small" onClick={() => setPhoneChat(false)}>Board</button> : null} />
  ) : (
    <OrchestratorStart boardId={board.id} catalog={catalog} phone={phone} onStarted={refresh} onClose={() => setPhoneChat(false)} />
  );

  const header = (
    <header className="board-head">
      {!phone ? (
        <button type="button" className="btn btn-secondary btn-small" aria-pressed={!chatOpen} onClick={() => setChatOpen(!chatOpen)}>{chatOpen ? 'Hide chat' : 'Show chat'}</button>
      ) : (
        <button type="button" className="btn btn-secondary btn-small" onClick={() => setPhoneChat(true)}>Orchestrator</button>
      )}
      <button type="button" className="btn btn-primary btn-small" onClick={() => go({ card: 'new', settings: false })}>New card</button>
      <label htmlFor="board-pick" className="visually-hidden">Board</label>
      <select id="board-pick" className="input board-pick" value={board.id} onChange={(event) => {
        if (event.target.value === '__new') {
          go({ board: null, card: null, settings: false });
          setBoards([]);
          return;
        }
        go({ board: event.target.value, card: null, settings: false });
      }}>
        {boards?.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        <option value="__new">+ New board…</option>
      </select>
      <span className="muted small" data-testid="running">{board.running} running</span>
      <button type="button" className="link-btn board-settings-link" onClick={() => go({ settings: true, card: null })}>Board settings</button>
    </header>
  );

  const columns = phone ? (
    <>
      <div role="tablist" aria-label="Columns" className="column-tabs">
        {COLUMNS.map((column) => (
          <button key={column.key} type="button" role="tab" aria-selected={phoneColumn === column.key} onClick={() => setPhoneColumn(column.key)}>
            {column.label} <span className="muted">{byColumn(column.key).length}</span>
          </button>
        ))}
      </div>
      <div className="column phone-column">
        {byColumn(phoneColumn).map((card) => (
          <CardTile key={card.id} card={card} roles={board.roles} now={now} draggable={false} onOpen={() => go({ card: card.id })} onDragStart={() => undefined} />
        ))}
        {byColumn(phoneColumn).length === 0 ? <p className="empty">Nothing here.</p> : null}
      </div>
    </>
  ) : (
    <div className="columns">
      {COLUMNS.map((column) => {
        const list = byColumn(column.key);
        return (
          <section key={column.key} aria-label={column.label} className={`column${dragging ? ' droppable' : ''}`}
            onDragOver={(event) => { if (dragging) { event.preventDefault(); } }}
            onDrop={(event) => { event.preventDefault(); void drop(column.key, null); }}>
            <div className="column-head">{column.label} · {list.length}</div>
            {list.map((card) => (
              <div key={card.id} onDragOver={(event) => { if (dragging) { event.preventDefault(); } }}
                onDrop={(event) => { event.preventDefault(); event.stopPropagation(); void drop(column.key, card.id); }}>
                <CardTile card={card} roles={board.roles} now={now} draggable onOpen={() => go({ card: card.id })} onDragStart={() => setDragging(card.id)} />
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );

  if (route.settings) {
    return (
      <main className="page page-wide">
        <BoardSettings key={`${board.id}-${board.roles.map((role) => role.agent).join()}`} board={board} catalog={catalog} onClose={() => go({ settings: false })} onChanged={refresh}
          onArchived={() => { go({ board: null, settings: false, card: null }); refresh(); }} />
      </main>
    );
  }

  return (
    <main className={`board${chatOpen && !phone ? '' : ' full'}`}>
      {phone && phoneChat ? <aside aria-label="Orchestrator chat" className="board-chat phone-chat">{orchestrator}</aside> : null}
      {!phone && chatOpen ? <aside aria-label="Orchestrator chat" className="board-chat">{orchestrator}</aside> : null}
      {!(phone && phoneChat) ? (
        <section aria-label="Board" className="board-main">
          {phone ? <div className="phone-head"><h1>{board.name}</h1></div> : null}
          {header}
          {notice ? <p className="form-error" role="alert">{notice}</p> : null}
          {error ? <p className="form-error" role="alert">{error}</p> : null}
          {columns}
        </section>
      ) : null}
      {route.card ? (
        <CardDrawer key={route.card} board={board} cards={cards} card={route.card === 'new' ? null : openCard}
          onClose={() => go({ card: null })} onChanged={refresh} />
      ) : null}
    </main>
  );
}

/** Before the first message there's no orchestrator thread yet: the first message starts it. */
function OrchestratorStart({ boardId, catalog, phone, onStarted, onClose }: {
  boardId: string; catalog: CatalogResponse | null; phone: boolean; onStarted: () => void; onClose: () => void;
}) {
  const send = async (content: string, attachments: AttachmentRecord[]) => {
    await api.messageOrchestrator(boardId, content, attachments);
    onStarted();
    return true;
  };
  return (
    <section aria-label="Orchestrator" className="thread thread-panel">
      <PanelHeader title="Orchestrator" detail="Claude Code" actions={phone ? <button type="button" className="btn btn-ghost btn-small" onClick={onClose}>Board</button> : null} />
      <div className="thread-scroll">
        <div className="thread-body">
          <p className="muted">
            Tell the orchestrator what you want done. It turns it into cards, sets their stages and order, and keeps an eye on them.
            It reads this board’s instructions and decisions with every message.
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

function NewBoard({ onCreated }: { onCreated: (id: string) => void }) {
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [prefix, setPrefix] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="page">
      <h1>New board</h1>
      <p className="hint">A board holds the cards for one project folder. Its orchestrator plans the work; workers on Claude Code and Codex do it.</p>
      <form className="section" onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        setError(null);
        api.newBoard({ name, folder, ...(prefix.trim() ? { cardPrefix: prefix.trim() } : {}) })
          .then((board) => onCreated(board.id), (failure: unknown) => setError(errorMessage(failure)))
          .finally(() => setBusy(false));
      }}>
        <div className="field">
          <label htmlFor="nb-name" className="label">Name</label>
          <input id="nb-name" className="input input-wide" value={name} onChange={(event) => setName(event.target.value)} placeholder="Agent Hub" />
        </div>
        <div className="field">
          <label htmlFor="nb-folder" className="label">Project folder</label>
          <input id="nb-folder" className="input input-wide mono" value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="~/Projects/site" />
          <span className="hint">Workers work here. A git repository is best: builds happen on a branch per card.</span>
        </div>
        <div className="field">
          <label htmlFor="nb-prefix" className="label">Card prefix (optional)</label>
          <input id="nb-prefix" className="input mono" value={prefix} onChange={(event) => setPrefix(event.target.value.toUpperCase())} placeholder="AH" maxLength={6} />
        </div>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
        <div className="buttons"><button type="submit" className="btn btn-primary" disabled={busy || !name.trim() || !folder.trim()}>Create board</button></div>
      </form>
    </main>
  );
}
