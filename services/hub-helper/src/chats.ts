/**
 * Chats (BUILD-PLAN.md section 7, M3): the folder list, the thread view's
 * data, and what the composer does. CloudCLI holds the sessions and their
 * history; the hub adds threads (a chat's sessions across agents), the
 * permission rules of hub sessions, and the Inbox.
 *
 * A session found here becomes a thread lazily: on its first send, schedule
 * or handoff from the hub, never just by being opened (section 2).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ConflictError, NotFoundError } from './approvals/service.js';
import type {
  CloudCliRest, HistoryMessage, ModelOption, ProviderCapabilities, RunningSession, ScheduledMessage,
} from './cloudcli/rest.js';
import type { SessionChannel } from './cloudcli/socket.js';
import type {
  Agent, AttachmentRecord, CatalogAgent, CatalogResponse, ChatApprovalMarker, ChatFolder, ChatHistory, ChatListItem, ChatListResponse,
  ChatMessage, ChatSort, ChatView, Delivery, FolderKind, HiddenChat, PermissionModeOption, QueuedView, ScheduledView, Selection,
} from './contract.js';
import { getSetting, iso, newId, setSetting, type Clock, type Db } from './db.js';
import type { ChatImages } from './chat-images.js';
import type { HubEvents } from './events.js';
import { HUB_AUTO, rememberInfo } from './rules.js';
import { parseQuestions } from './approvals/action.js';
import { handoffView, type HandoffRow } from './handoffs.js';
import { toChatMessage, type LiveSessions } from './live.js';
import type { Logger } from './log.js';
import { defaultMode, sessionPreamble, UNGATED_MODES, type StartThreadInput, type ThreadService, type ThreadSessionRow } from './threads.js';

export const CHAT_IMPORT_ROOTS_KEY = 'chats.import_roots';
/** What the hub hid, keyed by the session the list showed: its title and every session it covered (a thread has several). */
export const HIDDEN_CHATS_KEY = 'chats.hidden';
/** Folders pinned to the top of Chats: real paths, or `loose` for "No folder". Shared by every device. */
export const PINNED_FOLDERS_KEY = 'chats.pinned_folders';
export const CHAT_SORT_KEY = 'chats.sort';
const LOOSE_KEY = 'loose';

type HiddenRecord = { title: string; agent: Agent; folder: string | null; hiddenAt: string; sessions: string[] };

/** A 409 with its own code, so the UI can tell "busy" from "background work". */
export class ChatConflict extends ConflictError {
  constructor(message: string, readonly code: 'BUSY' | 'BACKGROUND_WORK' | 'NOT_ACTIVE' | 'HANDOFF_PENDING' | 'CONFLICT') {
    super(message);
  }
}

export type ChatRest = Pick<CloudCliRest, 'projects' | 'recentSessions' | 'messages' | 'tokenUsage' | 'models' | 'capabilities' | 'authStatus'
  | 'clearContext' | 'scheduledMessages' | 'scheduleMessage' | 'cancelScheduledMessage' | 'uploadAttachment' | 'running' | 'session' | 'activeModel'
  | 'archiveSession' | 'deleteSession' | 'restoreSession' | 'archivedSessions'>;

export type ChatDeps = {
  db: Db;
  rest: ChatRest;
  channel: SessionChannel;
  threads: ThreadService;
  live: LiveSessions;
  events: HubEvents;
  log: Logger;
  /** Where "No folder" chats get their own folder (`~/.agent-hub/loose`). */
  looseRoot: string;
  /** Lines the hub puts before your message in some threads (the orchestrator's board context). */
  prefixFor?: (threadId: string) => string | null;
  /** Turns history images into hub URLs; without it, images are left out. */
  images?: ChatImages;
  clock?: Clock;
};

export const AGENT_LABEL: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex' };

/**
 * The permission modes a hub chat offers (section 1). Claude's `auto` and `bypassPermissions` skip the permission
 * callback, so nothing could be gated; they aren't offered. Codex's `default` can't ask either (it fails where it
 * would need approval), so Codex gets only `acceptEdits`, with push and uploads going through the Inbox.
 * "Board rules" comes with boards (M4).
 */
const MODES: Record<Agent, PermissionModeOption[]> = {
  claude: [
    { value: 'default', label: 'Ask before acting', description: 'Asks before edits and commands. Prompts reach the Inbox and your phone.' },
    { value: 'acceptEdits', label: 'Accept edits', description: 'Edits files in this folder without asking; still asks before commands.' },
    { value: HUB_AUTO, label: 'Auto · hub checks', description: 'The hub allows edits in this folder and everyday commands, and asks you for pushes, pull requests, '
      + 'uploads, installs, network tools, sudo and anything outside the folder. It judges commands by their text, so a script Claude writes and runs '
      + 'isn’t checked: a convenience, not a lock.' },
    { value: 'auto', label: 'Claude auto', description: 'Claude Code’s own auto mode: Claude decides what to run. The hub can’t stop anything here, '
      + 'pushes and uploads included, and you won’t see prompts in the Inbox.' },
    { value: 'plan', label: 'Plan only', description: 'Reads and plans; changes nothing until you switch modes.' },
  ],
  codex: [
    { value: 'acceptEdits', label: 'Work in this folder', description: 'Edits and runs commands inside the folder. Push, pull requests and uploads wait for you in the Inbox.' },
  ],
};

export function permissionModes(agent: Agent): PermissionModeOption[] {
  return MODES[agent];
}

/** Chats the Codex app started without a folder live in ~/Documents/Codex/<date>/<name>; the hub's own in looseRoot. */
export function isLooseFolder(folder: string, looseRoot: string): boolean {
  const codexScratch = path.join(os.homedir(), 'Documents', 'Codex') + path.sep;
  return folder === looseRoot || folder.startsWith(looseRoot + path.sep) || folder.startsWith(codexScratch);
}

const isAgent = (value: string): value is Agent => value === 'claude' || value === 'codex';

const PREAMBLE_START = 'You are running in an Agent Hub session.';

const CONTEXT_START = '[Agent Hub board context]';
const CONTEXT_END = '[/Agent Hub board context]';

/** The hub's first lines carry the hub_ref, and an orchestrator's messages the board context; they're for the agent, not for you. */
export function stripPreamble(content: string): string {
  let text = content;
  if (text.startsWith(PREAMBLE_START)) {
    const end = text.indexOf('\n\n');
    text = end === -1 ? '' : text.slice(end + 2);
  }
  if (text.startsWith(CONTEXT_START)) {
    const end = text.indexOf(CONTEXT_END);
    text = end === -1 ? text : text.slice(end + CONTEXT_END.length).replace(/^\s+/, '');
  }
  return text;
}

function within(folder: string, root: string): boolean {
  return folder === root || folder.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function safeReal(folder: string): string {
  try {
    return fs.realpathSync(folder);
  } catch {
    return folder;
  }
}

export class ChatService {
  private catalogCache: { at: number; value: CatalogResponse } | null = null;
  private changedTimer: NodeJS.Timeout | null = null;
  private readonly clock: Clock;

  constructor(private readonly deps: ChatDeps) {
    this.clock = deps.clock ?? Date.now;
    // CloudCLI announces new and renamed sessions; the list refetches, at most once a second.
    deps.live.on('sessions', () => this.changed());
    // A run ended: send what was queued while it worked.
    deps.live.on('event', (sessionId: string, event: ChatMessage) => {
      if (event.kind === 'complete') {
        void this.onRunEnded(sessionId, Boolean(event.aborted)).catch((error: unknown) => deps.log.warn('sending the queued messages failed', { sessionId, error }));
      }
    });
  }

  changed(): void {
    if (this.changedTimer) {
      return;
    }
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null;
      this.deps.events.publish({ type: 'chats.changed' });
    }, 1000);
    this.changedTimer.unref();
  }

  importRoots(): string[] {
    return getSetting<string[]>(this.deps.db, CHAT_IMPORT_ROOTS_KEY, []);
  }

  // ── The folder list ──────────────────────────────────────────────────────

  async list(query = ''): Promise<ChatListResponse> {
    const { db, rest, looseRoot } = this.deps;
    const [recent, projects, running] = await Promise.all([
      rest.recentSessions(),
      rest.projects(),
      rest.running().catch((): RunningSession[] => []),
    ]);
    const projectPath = new Map(projects.map((project) => [project.projectId, project.fullPath || project.path]));
    const runningIds = new Set(running.map((session) => session.sessionId));
    const recentById = new Map(recent.map((session) => [session.sessionId, session]));

    const threadRows = db.prepare(`SELECT t.id, t.title, t.folder, t.updated_at, s.cloudcli_session_id AS active, s.agent
        FROM threads t JOIN thread_sessions s ON s.id = t.active_session_id WHERE t.kind = 'chat' AND t.archived_at IS NULL`)
      .all() as Array<{ id: string; title: string; folder: string; updated_at: string; active: string; agent: Agent }>;
    const sessionThread = new Map((db.prepare('SELECT cloudcli_session_id, thread_id FROM thread_sessions').all() as
      Array<{ cloudcli_session_id: string; thread_id: string }>).map((row) => [row.cloudcli_session_id, row.thread_id]));
    const threadSessions = new Map<string, string[]>();
    for (const [sessionId, threadId] of sessionThread) {
      threadSessions.set(threadId, [...(threadSessions.get(threadId) ?? []), sessionId]);
    }
    const openByThread = new Map((db.prepare(`SELECT thread_id, COUNT(*) AS n FROM inbox_items WHERE status = 'open' AND thread_id IS NOT NULL GROUP BY thread_id`)
      .all() as Array<{ thread_id: string; n: number }>).map((row) => [row.thread_id, row.n]));
    const openBySession = new Map((db.prepare(`SELECT cloudcli_session_id AS id, COUNT(*) AS n FROM inbox_items
        WHERE status = 'open' AND thread_id IS NULL AND cloudcli_session_id IS NOT NULL GROUP BY cloudcli_session_id`)
      .all() as Array<{ id: string; n: number }>).map((row) => [row.id, row.n]));

    type Placed = ChatListItem & { folder: string | null; fromHub: boolean };
    const items: Placed[] = [];
    const graceStart = iso(this.clock() - 2 * 60_000);
    for (const thread of threadRows) {
      const sessions = threadSessions.get(thread.id) ?? [thread.active];
      // Archived in CloudCLI (its sessions left CloudCLI's list): hidden here too. A brand-new chat gets a short grace.
      if (!sessions.some((id) => recentById.has(id)) && thread.updated_at < graceStart) {
        continue;
      }
      const last = [thread.updated_at, ...sessions.map((id) => recentById.get(id)?.lastActivity ?? '')].sort().at(-1)!;
      items.push({
        sessionId: thread.active, threadId: thread.id, title: thread.title, agent: thread.agent, lastActivity: last,
        running: sessions.some((id) => runningIds.has(id) || this.deps.live.isRunning(id)),
        needsYou: openByThread.get(thread.id) ?? 0, folder: thread.folder, fromHub: true,
      });
    }
    for (const session of recent) {
      if (!isAgent(session.provider) || sessionThread.has(session.sessionId)) {
        continue;
      }
      const raw = session.projectId ? projectPath.get(session.projectId) : undefined;
      items.push({
        sessionId: session.sessionId, threadId: null, title: session.sessionTitle || 'Untitled chat', agent: session.provider,
        lastActivity: session.lastActivity, running: runningIds.has(session.sessionId) || this.deps.live.isRunning(session.sessionId),
        needsYou: openBySession.get(session.sessionId) ?? 0, folder: raw ? safeReal(raw) : null, fromHub: false,
      });
    }

    const hidden = this.hiddenRecords();
    const hiddenIds = new Set(Object.values(hidden).flatMap((record) => record.sessions));
    const roots = this.importRoots();
    const needle = query.trim().toLowerCase();
    const visible = items.filter((item) => {
      // Just hidden: CloudCLI's list may still name it for a moment (and a new thread has a short grace).
      if (hiddenIds.has(item.sessionId)) {
        return false;
      }
      // Chats you started or continued in the hub always show; the roots narrow the import of everything else.
      if (!item.fromHub && roots.length > 0 && !(item.folder && roots.some((root) => within(item.folder!, root)))) {
        return false;
      }
      return !needle || item.title.toLowerCase().includes(needle) || (item.folder ?? '').toLowerCase().includes(needle);
    });

    const groups = new Map<string, ChatFolder & { latest: string }>();
    for (const item of visible) {
      const loose = item.folder === null || isLooseFolder(item.folder, looseRoot);
      const key = loose ? '\u0000loose' : item.folder!;
      let group = groups.get(key);
      if (!group) {
        const exists = !loose && fs.existsSync(item.folder!);
        const kind: FolderKind = loose ? 'loose' : exists && fs.existsSync(path.join(item.folder!, '.git')) ? 'repo' : 'folder';
        group = { folder: loose ? null : item.folder, name: loose ? 'No folder' : path.basename(item.folder!), kind, missing: !loose && !exists, pinned: false, chats: [], latest: '' };
        groups.set(key, group);
      }
      const { folder: _folder, fromHub: _fromHub, ...chat } = item;
      group.chats.push(chat);
      if (chat.lastActivity > group.latest) {
        group.latest = chat.lastActivity;
      }
    }
    // Pinned first; then newest activity (No folder included), or by name.
    const pinned = new Set(this.pinnedFolders());
    const sort = this.sort();
    const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
    const folders = [...groups.values()]
      .map((group) => ({ ...group, pinned: pinned.has(group.folder ?? LOOSE_KEY) }))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (sort === 'az' ? byName(a.name, b.name) : b.latest.localeCompare(a.latest)))
      .map(({ latest: _latest, ...group }) => ({
        ...group,
        chats: group.chats.sort((a, b) => (sort === 'az' ? byName(a.title, b.title) : 0) || b.lastActivity.localeCompare(a.lastActivity)),
      }));
    return { folders, importRoots: roots, hiddenCount: Object.keys(hidden).length, sort };
  }

  pinnedFolders(): string[] {
    return getSetting<string[]>(this.deps.db, PINNED_FOLDERS_KEY, []);
  }

  sort(): ChatSort {
    return getSetting<ChatSort>(this.deps.db, CHAT_SORT_KEY, 'recent');
  }

  /** Pins a folder to the top of Chats (null is "No folder"), or unpins it. */
  pin(folder: string | null, pinned: boolean): { pinned: string[] } {
    const key = folder ?? LOOSE_KEY;
    const next = this.pinnedFolders().filter((entry) => entry !== key);
    if (pinned) {
      next.push(key);
    }
    setSetting(this.deps.db, PINNED_FOLDERS_KEY, next, this.clock());
    this.deps.events.publish({ type: 'chats.changed' });
    return { pinned: next };
  }

  setSort(sort: ChatSort): { sort: ChatSort } {
    setSetting(this.deps.db, CHAT_SORT_KEY, sort, this.clock());
    this.deps.events.publish({ type: 'chats.changed' });
    return { sort };
  }

  // ── Hide, bring back, delete ─────────────────────────────────────────────

  private hiddenRecords(): Record<string, HiddenRecord> {
    return getSetting<Record<string, HiddenRecord>>(this.deps.db, HIDDEN_CHATS_KEY, {});
  }

  private saveHidden(records: Record<string, HiddenRecord>): void {
    setSetting(this.deps.db, HIDDEN_CHATS_KEY, records, this.clock());
  }

  /** Every CloudCLI session behind a chat in the list: all of a thread's sessions, or the bare one. Boards and Dot aren't chats. */
  private async targets(sessionId: string): Promise<{ title: string; agent: Agent; folder: string | null; sessions: string[]; threadId: string | null }> {
    const { threads } = this.deps;
    const row = threads.sessionRow(sessionId);
    if (row) {
      const thread = threads.thread(row.thread_id)!;
      if (thread.kind !== 'chat') {
        throw new ConflictError('This session belongs to a board or to Dot; manage it there.');
      }
      const sessions = threads.sessionsOf(thread.id);
      const active = sessions.find((session) => session.id === thread.active_session_id) ?? row;
      return { title: thread.title, agent: active.agent, folder: thread.folder, sessions: sessions.map((session) => session.cloudcli_session_id), threadId: thread.id };
    }
    let details;
    try {
      details = await this.deps.rest.session(sessionId);
    } catch (error) {
      if ((error as { status?: number }).status === 404) {
        throw new NotFoundError('chat not found');
      }
      throw error;
    }
    if (!isAgent(details.provider)) {
      throw new NotFoundError(`the hub shows Claude Code and Codex chats, not ${details.provider}`);
    }
    const folder = details.project ? safeReal(details.project.fullPath ?? details.project.path) : null;
    return { title: details.summary || 'Untitled chat', agent: details.provider, folder, sessions: [sessionId], threadId: null };
  }

  /** CloudCLI says "not found" for a session it already forgot: nothing left to do for that one. */
  private async ignoreMissing(work: Promise<unknown>): Promise<void> {
    try {
      await work;
    } catch (error) {
      if ((error as { status?: number }).status !== 404) {
        throw error;
      }
    }
  }

  /** Hides chats from the list (CloudCLI archives them). Nothing is deleted; `unhide` brings them back. */
  async hide(sessionIds: string[]): Promise<{ hidden: number }> {
    const records = this.hiddenRecords();
    let hidden = 0;
    for (const sessionId of new Set(sessionIds)) {
      const target = await this.targets(sessionId);
      for (const id of target.sessions) {
        await this.ignoreMissing(this.deps.rest.archiveSession(id));
      }
      records[sessionId] = { title: target.title, agent: target.agent, folder: target.folder, hiddenAt: iso(this.clock()), sessions: target.sessions };
      hidden += 1;
    }
    this.saveHidden(records);
    this.deps.events.publish({ type: 'chats.changed' });
    return { hidden };
  }

  async unhide(sessionIds: string[]): Promise<{ restored: number }> {
    const records = this.hiddenRecords();
    let restored = 0;
    for (const sessionId of new Set(sessionIds)) {
      const sessions = records[sessionId]?.sessions ?? (await this.targets(sessionId).catch(() => null))?.sessions ?? [sessionId];
      for (const id of sessions) {
        await this.ignoreMissing(this.deps.rest.restoreSession(id));
      }
      delete records[sessionId];
      restored += 1;
    }
    this.saveHidden(records);
    this.deps.events.publish({ type: 'chats.changed' });
    return { restored };
  }

  /**
   * Deletes chats for good: CloudCLI removes each session and its transcript files. A hub thread goes with all its
   * sessions. Refused while the agent is working, so a run never loses its transcript mid-turn.
   */
  async remove(sessionIds: string[]): Promise<{ deleted: number }> {
    const records = this.hiddenRecords();
    const planned: Array<{ key: string; sessions: string[]; threadId: string | null }> = [];
    for (const sessionId of new Set(sessionIds)) {
      const known = records[sessionId];
      const target = await this.targets(sessionId).catch((error: unknown) => {
        if (known && error instanceof NotFoundError) {
          return { sessions: known.sessions, threadId: null };
        }
        throw error;
      });
      for (const id of target.sessions) {
        const run = await this.runState(id);
        if (run.running) {
          throw new ChatConflict('An agent is still working in one of these chats. Stop it first, then delete.', 'BUSY');
        }
      }
      planned.push({ key: sessionId, sessions: target.sessions, threadId: target.threadId });
    }
    for (const plan of planned) {
      for (const id of plan.sessions) {
        await this.ignoreMissing(this.deps.rest.deleteSession(id));
      }
      if (plan.threadId) {
        this.deps.db.prepare('UPDATE threads SET archived_at = ?, updated_at = ? WHERE id = ?').run(iso(this.clock()), iso(this.clock()), plan.threadId);
      }
      delete records[plan.key];
    }
    this.saveHidden(records);
    this.deps.events.publish({ type: 'chats.changed' });
    return { deleted: planned.length };
  }

  /** Hidden chats: what the hub hid, plus Claude Code and Codex sessions archived in CloudCLI itself. */
  async hidden(): Promise<HiddenChat[]> {
    const records = this.hiddenRecords();
    const archived = await this.deps.rest.archivedSessions();
    const archivedIds = new Set(archived.map((session) => session.sessionId));
    const covered = new Set<string>();
    const out: HiddenChat[] = [];
    const folderName = (folder: string | null) => (folder === null || isLooseFolder(folder, this.deps.looseRoot) ? 'No folder' : path.basename(folder));
    let pruned = false;
    for (const [sessionId, record] of Object.entries(records)) {
      // Brought back elsewhere (CloudCLI's own UI): not hidden any more.
      if (!record.sessions.some((id) => archivedIds.has(id))) {
        delete records[sessionId];
        pruned = true;
        continue;
      }
      record.sessions.forEach((id) => covered.add(id));
      out.push({ sessionId, title: record.title, agent: record.agent, folder: record.folder, folderName: folderName(record.folder), hiddenAt: record.hiddenAt });
    }
    if (pruned) {
      this.saveHidden(records);
    }
    for (const session of archived) {
      if (covered.has(session.sessionId) || !isAgent(session.provider)) {
        continue;
      }
      const row = this.deps.threads.sessionRow(session.sessionId);
      if (row && this.deps.threads.thread(row.thread_id)?.kind !== 'chat') {
        continue;
      }
      const folder = session.projectPath ? safeReal(session.projectPath) : null;
      const title = row ? this.deps.threads.thread(row.thread_id)!.title : session.sessionTitle && session.sessionTitle !== session.sessionId ? session.sessionTitle : 'Untitled chat';
      out.push({ sessionId: session.sessionId, title, agent: session.provider, folder, folderName: folderName(folder), hiddenAt: session.lastActivity });
    }
    return out.sort((a, b) => (b.hiddenAt ?? '').localeCompare(a.hiddenAt ?? ''));
  }

  // ── Catalog ──────────────────────────────────────────────────────────────

  async catalog(): Promise<CatalogResponse> {
    if (this.catalogCache && this.clock() - this.catalogCache.at < 5 * 60_000) {
      return this.catalogCache.value;
    }
    const { rest } = this.deps;
    const capabilities = await rest.capabilities().catch((): ProviderCapabilities[] => []);
    const agents = await Promise.all((['claude', 'codex'] as const).map(async (agent): Promise<CatalogAgent> => {
      const [models, auth] = await Promise.all([
        rest.models(agent).catch((): ModelOption[] => []),
        rest.authStatus(agent).catch(() => null),
      ]);
      const caps = capabilities.find((entry) => entry.provider === agent);
      return {
        agent,
        label: AGENT_LABEL[agent],
        models: models.map((model) => ({
          value: model.value, label: model.label, description: model.description ?? '',
          efforts: model.effort?.values.map((entry) => entry.value) ?? [], defaultEffort: model.effort?.default ?? null,
        })),
        permissionModes: MODES[agent],
        defaultPermissionMode: defaultMode(agent),
        supportsClearContext: Boolean(caps?.supportsContextClearing),
        billedTo: billedTo(agent, auth),
      };
    }));
    const value = { agents };
    this.catalogCache = { at: this.clock(), value };
    return value;
  }

  // ── One chat ─────────────────────────────────────────────────────────────

  async view(sessionId: string): Promise<ChatView> {
    const { db, rest, threads } = this.deps;
    const row = threads.sessionRow(sessionId);
    let active: { cloudcliId: string; agent: Agent; selection: Selection };
    let base: Pick<ChatView, 'title' | 'folder' | 'folderName' | 'thread'>;

    if (row) {
      const thread = threads.thread(row.thread_id)!;
      const sessions = threads.sessionsOf(thread.id);
      const current = sessions.find((session) => session.id === thread.active_session_id) ?? row;
      const ids = sessions.map((session) => session.id);
      const placeholders = ids.map(() => '?').join(', ');
      const approvals = db.prepare(`SELECT a.id, a.thread_session_id, a.agent, a.summary, a.status, a.source, a.received_at, a.interrupted_at,
            a.decided_at, a.decision, a.decided_via, a.tool_name, a.input_json, i.id AS item_id
          FROM approvals a LEFT JOIN inbox_items i ON i.approval_id = a.id WHERE a.thread_session_id IN (${placeholders}) ORDER BY a.received_at`)
        .all(...ids) as Array<{
          id: string; thread_session_id: string; agent: Agent; summary: string | null; status: ChatApprovalMarker['status'];
          source: ChatApprovalMarker['source']; received_at: string; interrupted_at: string | null; decided_at: string | null;
          decision: ChatApprovalMarker['decision']; decided_via: string | null; item_id: string | null; tool_name: string; input_json: string;
        }>;
      const bySessionId = new Map(sessions.map((session) => [session.id, session.cloudcli_session_id]));
      const handoffs = db.prepare('SELECT * FROM handoffs WHERE thread_id = ? ORDER BY created_at').all(thread.id) as HandoffRow[];
      active = { cloudcliId: current.cloudcli_session_id, agent: current.agent, selection: selectionOf(current) };
      base = {
        title: thread.title,
        folder: thread.folder,
        folderName: path.basename(thread.folder),
        thread: {
          id: thread.id,
          activeSessionId: current.cloudcli_session_id,
          sessions: sessions.map((session) => ({
            sessionId: session.cloudcli_session_id, ordinal: session.ordinal, agent: session.agent, selection: selectionOf(session),
            startedFromHandoffId: session.started_from_handoff_id, createdAt: session.created_at, hubTools: session.hub_tools === 1,
          })),
          handoffs: handoffs.map((handoff) => handoffView(handoff, (id) => threads.sessionById(id))),
          approvals: approvals.map((approval): ChatApprovalMarker => ({
            id: approval.id, sessionId: bySessionId.get(approval.thread_session_id) ?? '', itemId: approval.item_id,
            agent: approval.agent, summary: approval.summary ?? '', status: approval.status, source: approval.source,
            receivedAt: approval.received_at, interruptedAt: approval.interrupted_at, decidedAt: approval.decided_at,
            decision: approval.decision, decidedVia: approval.decided_via,
            ...(({ offer, blocked }) => ({ remember: offer, rememberBlocked: blocked }))(rememberInfo(db, approval)),
            questions: approval.status === 'live' ? parseQuestions(approval.tool_name, (() => { try { return JSON.parse(approval.input_json) as unknown; } catch { return null; } })()) : null,
          })),
        },
      };
    } else {
      let details;
      try {
        details = await rest.session(sessionId);
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          throw new NotFoundError('chat not found');
        }
        throw error;
      }
      if (!isAgent(details.provider)) {
        throw new NotFoundError(`the hub shows Claude Code and Codex chats, not ${details.provider}`);
      }
      const folder = details.project ? safeReal(details.project.fullPath ?? details.project.path) : null;
      const current = await rest.activeModel(details.provider, sessionId).catch(() => null);
      const mode = current?.permissionMode && !UNGATED_MODES.includes(current.permissionMode)
        && MODES[details.provider].some((option) => option.value === current.permissionMode)
        ? current.permissionMode : defaultMode(details.provider);
      active = { cloudcliId: sessionId, agent: details.provider, selection: { model: current?.model ?? null, effort: current?.effort ?? null, permissionMode: mode } };
      base = {
        title: details.summary || 'Untitled chat',
        folder,
        folderName: folder === null || isLooseFolder(folder, this.deps.looseRoot) ? 'No folder' : path.basename(folder),
        thread: null,
      };
    }

    const queued = base.thread ? this.queuedOf(base.thread.id) : [];
    const [run, tokens, scheduled] = await Promise.all([
      this.runState(active.cloudcliId),
      rest.tokenUsage(active.cloudcliId).then((usage) => ({ used: usage.used, total: usage.total })).catch(() => null),
      rest.scheduledMessages(active.cloudcliId).catch((): ScheduledMessage[] => []),
    ]);
    return {
      sessionId,
      ...base,
      agent: active.agent,
      selection: active.selection,
      run,
      tokens,
      scheduled: scheduled.filter((message) => message.status === 'pending' || message.status === 'failed')
        .map((message): ScheduledView => ({ id: message.id, content: stripPreamble(message.content), scheduledFor: message.scheduledFor, status: message.status ?? 'pending' })),
      queued,
    };
  }

  async history(sessionId: string, limit: number, offset: number): Promise<ChatHistory> {
    const page = await this.deps.rest.messages(sessionId, limit, offset);
    return {
      messages: page.messages.map((message) => this.historyMessage(message)),
      total: page.total,
      hasMore: page.hasMore,
      offset: page.offset,
    };
  }

  private historyMessage(message: HistoryMessage): ChatMessage {
    const converted = toChatMessage(message as Record<string, unknown>, message.id);
    if (converted.role === 'user' && converted.content) {
      converted.content = stripPreamble(converted.content);
    }
    if (this.deps.images && Array.isArray(message.images) && message.images.length > 0) {
      const urls = message.images.map((image) => this.deps.images!.register(image)).filter((url): url is string => url !== null);
      if (urls.length > 0) {
        converted.images = urls;
      }
    }
    return converted;
  }

  private async runState(cloudcliId: string) {
    const running = await this.deps.rest.running().catch((): RunningSession[] => []);
    const entry = running.find((session) => session.sessionId === cloudcliId);
    return {
      running: Boolean(entry) || this.deps.live.isRunning(cloudcliId),
      background: Boolean(entry?.background),
      canInterrupt: entry ? entry.canInterrupt !== false : this.deps.live.isRunning(cloudcliId),
    };
  }

  /**
   * Refuses to send while the agent is working (CloudCLI would refuse too), and asks first while background work runs:
   * a send then stops that work (section 1).
   */
  async guardIdle(cloudcliId: string, force: boolean): Promise<void> {
    let run = await this.runState(cloudcliId);
    // The run just ended here, but CloudCLI still lists it for a moment: look again before saying "busy".
    for (let attempt = 0; attempt < 5 && run.running && !run.background && this.deps.live.justCompleted(cloudcliId); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      run = await this.runState(cloudcliId);
    }
    if (run.running && !run.background) {
      throw new ChatConflict('The agent is still working. Wait for it to finish, or stop it first.', 'BUSY');
    }
    if (run.background && !force) {
      throw new ChatConflict('Background work is running in this session. Sending now stops it.', 'BACKGROUND_WORK');
    }
  }

  /** The session the composer sends to, adopting a bare CloudCLI session on first use. */
  async activeRow(sessionId: string): Promise<ThreadSessionRow> {
    const { threads } = this.deps;
    const row = await threads.adopt(sessionId);
    const thread = threads.thread(row.thread_id)!;
    if (thread.active_session_id !== row.id) {
      const active = threads.sessionById(thread.active_session_id!)!;
      throw new ChatConflict(`This chat continues in a newer ${AGENT_LABEL[active.agent]} session. To go back to ${AGENT_LABEL[row.agent]}, pick it in the agent picker.`, 'NOT_ACTIVE');
    }
    const pending = this.deps.db.prepare("SELECT id FROM handoffs WHERE thread_id = ? AND status = 'drafting'").get(thread.id);
    if (pending) {
      throw new ChatConflict('A handoff summary is being written. Send it or discard it first.', 'HANDOFF_PENDING');
    }
    return row;
  }

  // ── Composer ─────────────────────────────────────────────────────────────

  async start(input: Omit<StartThreadInput, 'folder' | 'kind'> & { folder: string | null; attachments?: AttachmentRecord[] }) {
    if (input.permissionMode && !MODES[input.agent].some((option) => option.value === input.permissionMode)) {
      throw new ConflictError(`${input.permissionMode} isn't a mode the hub offers for ${AGENT_LABEL[input.agent]}`);
    }
    const folder = input.folder ?? this.newLooseFolder(input.message);
    const started = await this.deps.threads.start({ ...input, folder, kind: 'chat' }, input.attachments?.length ? { attachments: input.attachments } : {});
    this.changed();
    return started;
  }

  /** A fresh folder for a chat that doesn't belong anywhere (`~/.agent-hub/loose/<date>-<words>`). */
  newLooseFolder(message: string): string {
    const words = message.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').slice(0, 4).join('-') || 'chat';
    const date = iso(this.clock()).slice(0, 10);
    let folder = path.join(this.deps.looseRoot, `${date}-${words}`);
    for (let n = 2; fs.existsSync(folder); n += 1) {
      folder = path.join(this.deps.looseRoot, `${date}-${words}-${n}`);
    }
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  }

  async send(sessionId: string, input: { content: string; attachments: AttachmentRecord[]; force: boolean; selection?: Selection | undefined; queue?: boolean }):
    Promise<{ sessionId: string; threadId: string; delivery: Delivery }> {
    const row = await this.activeRow(sessionId);
    if (input.queue) {
      const run = await this.runState(row.cloudcli_session_id);
      if (run.running && !run.background) {
        return { sessionId: row.cloudcli_session_id, threadId: row.thread_id, delivery: await this.whileRunning(row, input.content, input.attachments) };
      }
      if (this.queuedOf(row.thread_id).length > 0) {
        // Held after a Stop: this one goes after them, all together.
        this.enqueue(row.thread_id, input.content, input.attachments);
        await this.flushQueue(row.cloudcli_session_id);
        return { sessionId: row.cloudcli_session_id, threadId: row.thread_id, delivery: 'sent' };
      }
    }
    await this.guardIdle(row.cloudcli_session_id, input.force);
    if (input.selection) {
      this.applySelection(row, input.selection);
    }
    const current = this.deps.threads.sessionById(row.id)!;
    const prefix = this.deps.prefixFor?.(row.thread_id) ?? null;
    await this.deps.threads.send(current, prefix ? `${prefix}\n\n${input.content}` : input.content,
      input.attachments.length ? { attachments: input.attachments } : {});
    this.deps.events.publish({ type: 'thread.changed', id: row.thread_id });
    this.changed();
    return { sessionId: row.cloudcli_session_id, threadId: row.thread_id, delivery: 'sent' };
  }

  // ── Messages while the agent works ───────────────────────────────────────

  /**
   * Claude takes a message into its running turn (it reads it at its next step, as in Claude Code). Codex can't, and
   * neither can a turn that's just ending: those wait in the queue and go when the run ends.
   */
  private async whileRunning(row: ThreadSessionRow, content: string, attachments: AttachmentRecord[]): Promise<Delivery> {
    if (row.agent === 'claude' && row.preamble_sent && this.queuedOf(row.thread_id).length === 0) {
      const steered = await this.deps.channel.steerMessage(row.cloudcli_session_id, content,
        attachments.length ? { attachments } : {}).catch(() => 'unavailable' as const);
      if (steered === 'accepted') {
        this.deps.events.publish({ type: 'thread.changed', id: row.thread_id });
        return 'steered';
      }
    }
    this.enqueue(row.thread_id, content, attachments);
    // The run may have ended while this was on its way: then nothing would send it.
    const after = await this.runState(row.cloudcli_session_id);
    if (!after.running && !this.deps.live.isRunning(row.cloudcli_session_id)) {
      await this.flushQueue(row.cloudcli_session_id).catch((error: unknown) => this.deps.log.warn('sending the queued message failed', { error }));
      return 'sent';
    }
    return 'queued';
  }

  private enqueue(threadId: string, content: string, attachments: AttachmentRecord[]): void {
    this.deps.db.prepare('INSERT INTO queued_messages (id, thread_id, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(newId(this.clock()), threadId, content, JSON.stringify(attachments), iso(this.clock()));
    this.deps.events.publish({ type: 'thread.changed', id: threadId });
  }

  private queuedRows(threadId: string) {
    return this.deps.db.prepare('SELECT * FROM queued_messages WHERE thread_id = ? ORDER BY created_at, rowid').all(threadId) as
      Array<{ id: string; content: string; attachments_json: string; created_at: string }>;
  }

  queuedOf(threadId: string): QueuedView[] {
    return this.queuedRows(threadId).map((row) => ({
      id: row.id, content: row.content, attachments: (JSON.parse(row.attachments_json) as unknown[]).length, createdAt: row.created_at,
    }));
  }

  cancelQueued(id: string): { ok: true } {
    const row = this.deps.db.prepare('SELECT thread_id FROM queued_messages WHERE id = ?').get(id) as { thread_id: string } | undefined;
    if (!row) {
      throw new NotFoundError('that message already went, or was removed');
    }
    this.deps.db.prepare('DELETE FROM queued_messages WHERE id = ?').run(id);
    this.deps.events.publish({ type: 'thread.changed', id: row.thread_id });
    return { ok: true };
  }

  /**
   * The run ended: what was queued goes as one message, in order (as Claude Code and Codex do). Held after you press
   * Stop, and while an approval waits for you, so a queued message never answers for you; "Send now" sends it then.
   */
  async onRunEnded(cloudcliSessionId: string, aborted: boolean): Promise<void> {
    const row = this.deps.threads.sessionRow(cloudcliSessionId);
    if (!row || aborted || this.queuedRows(row.thread_id).length === 0) {
      if (row && aborted) {
        this.deps.events.publish({ type: 'thread.changed', id: row.thread_id });
      }
      return;
    }
    const waiting = this.deps.db.prepare(`SELECT 1 FROM approvals a JOIN thread_sessions s ON s.id = a.thread_session_id
        WHERE s.thread_id = ? AND a.status IN ('interrupting', 'waiting')`).get(row.thread_id);
    if (waiting) {
      this.deps.events.publish({ type: 'thread.changed', id: row.thread_id });
      return;
    }
    await this.flushQueue(cloudcliSessionId);
  }

  /** Sends everything queued in this chat now, as one message. */
  async flushQueue(sessionId: string): Promise<{ ok: true }> {
    const row = await this.activeRow(sessionId);
    const rows = this.queuedRows(row.thread_id);
    if (rows.length === 0) {
      return { ok: true };
    }
    const content = rows.map((entry) => entry.content).filter((text) => text.trim()).join('\n\n');
    const attachments = rows.flatMap((entry) => JSON.parse(entry.attachments_json) as AttachmentRecord[]).slice(0, 10);
    const remove = this.deps.db.prepare('DELETE FROM queued_messages WHERE id = ?');
    for (const entry of rows) {
      remove.run(entry.id);
    }
    try {
      await this.send(row.cloudcli_session_id, { content, attachments, force: false });
    } catch (error) {
      // Back in the queue, as they were, for "Send now".
      const restore = this.deps.db.prepare('INSERT INTO queued_messages (id, thread_id, content, attachments_json, created_at) VALUES (?, ?, ?, ?, ?)');
      for (const entry of rows) {
        restore.run(entry.id, row.thread_id, entry.content, entry.attachments_json, entry.created_at);
      }
      this.deps.events.publish({ type: 'thread.changed', id: row.thread_id });
      throw error;
    }
    return { ok: true };
  }

  stop(sessionId: string): { ok: true } {
    const row = this.deps.threads.sessionRow(sessionId);
    const thread = row ? this.deps.threads.thread(row.thread_id) : null;
    const active = thread ? this.deps.threads.sessionById(thread.active_session_id!) : null;
    this.deps.channel.send({ type: 'chat.abort', sessionId: active?.cloudcli_session_id ?? sessionId });
    return { ok: true };
  }

  setSelection(sessionId: string, selection: Selection): Selection {
    const row = this.deps.threads.sessionRow(sessionId);
    if (!row) {
      throw new ChatConflict('This chat isn\'t in the hub yet; the choice is sent with your next message.', 'CONFLICT');
    }
    this.applySelection(row, selection);
    this.deps.events.publish({ type: 'thread.changed', id: row.thread_id });
    return selectionOf(this.deps.threads.sessionById(row.id)!);
  }

  private applySelection(row: ThreadSessionRow, selection: Selection): void {
    if (!MODES[row.agent].some((option) => option.value === selection.permissionMode)) {
      throw new ConflictError(`${selection.permissionMode} isn't a mode the hub offers for ${AGENT_LABEL[row.agent]}`);
    }
    this.deps.threads.setSelection(row.id, selection);
  }

  async clearContext(sessionId: string): Promise<{ ok: true }> {
    const row = this.deps.threads.sessionRow(sessionId);
    const agent = row?.agent ?? (await this.deps.rest.session(sessionId)).provider;
    if (agent !== 'claude') {
      throw new ConflictError('Only Claude Code sessions can clear their context.');
    }
    const target = row ? this.deps.threads.sessionById(this.deps.threads.thread(row.thread_id)!.active_session_id!)! : null;
    const id = target?.cloudcli_session_id ?? sessionId;
    await this.guardIdle(id, false);
    await this.deps.rest.clearContext(id);
    return { ok: true };
  }

  async schedule(sessionId: string, input: { content: string; at: string }): Promise<ScheduledView> {
    if (Date.parse(input.at) <= this.clock()) {
      throw new ConflictError('Pick a time in the future.');
    }
    const row = await this.activeRow(sessionId);
    const content = row.preamble_sent ? input.content : `${sessionPreamble(row.agent, row.hub_ref)}\n\n${input.content}`;
    const stored = await this.deps.rest.scheduleMessage({
      sessionId: row.cloudcli_session_id, content, scheduledFor: new Date(input.at).toISOString(), options: this.deps.threads.sendOptions(row),
    });
    this.deps.events.publish({ type: 'thread.changed', id: row.thread_id });
    return { id: stored.id, content: input.content, scheduledFor: stored.scheduledFor, status: stored.status ?? 'pending' };
  }

  async cancelScheduled(id: string): Promise<{ ok: true }> {
    await this.deps.rest.cancelScheduledMessage(id);
    return { ok: true };
  }

  async upload(name: string, mimeType: string, bytes: Buffer): Promise<AttachmentRecord> {
    const safeName = path.basename(name).replace(/[\u0000-\u001f]/g, '').slice(0, 200) || 'file';
    const stored = await this.deps.rest.uploadAttachment(safeName, mimeType, bytes);
    const previewUrl = mimeType.startsWith('image/') ? this.deps.images?.registerBytes(bytes, mimeType) ?? null : null;
    return { path: stored.path, name: stored.name ?? safeName, mimeType: stored.mimeType ?? mimeType, size: stored.size ?? bytes.length,
      ...(previewUrl ? { previewUrl } : {}) };
  }

  /** Sessions this chat view should get live events for: every session of its thread. */
  sessionsToWatch(sessionId: string): string[] {
    const row = this.deps.threads.sessionRow(sessionId);
    return row ? this.deps.threads.sessionsOf(row.thread_id).map((session) => session.cloudcli_session_id) : [sessionId];
  }
}

function selectionOf(row: ThreadSessionRow): Selection {
  return { model: row.model, effort: row.effort, permissionMode: row.permission_mode ?? defaultMode(row.agent) };
}

function billedTo(agent: Agent, auth: { installed: boolean; authenticated: boolean; email: string | null; method: string | null } | null): CatalogAgent['billedTo'] {
  if (!auth || !auth.installed) {
    return { label: `${AGENT_LABEL[agent]} isn't installed`, detail: null, known: false };
  }
  if (!auth.authenticated) {
    // CloudCLI checks a credentials file; a Claude login kept in the macOS Keychain doesn't show there, though sessions work.
    return { label: agent === 'claude' ? 'Claude account' : 'ChatGPT account', detail: 'CloudCLI couldn\'t confirm the login, so the plan isn\'t shown.', known: false };
  }
  const apiKey = (auth.method ?? '').toLowerCase().includes('key');
  const label = apiKey ? (agent === 'claude' ? 'Anthropic API key' : 'OpenAI API key') : (agent === 'claude' ? 'Claude plan' : 'ChatGPT plan');
  return { label, detail: auth.email, known: true };
}
