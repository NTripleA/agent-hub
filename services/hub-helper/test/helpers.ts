import { EventEmitter } from 'node:events';

import type { ApprovableAction, ApprovableResult } from '../src/approvals/approvable.js';
import { ApprovalService } from '../src/approvals/service.js';
import {
  CloudCliError, type AuthStatus, type CloudCliProject, type HistoryMessage, type HistoryPage, type ModelOption, type ProviderCapabilities,
  type RecentSession, type RunningSession, type ScheduledMessage, type SessionDetails, type StoredAttachment, type TokenUsage,
  type ArchivedSession,
} from '../src/cloudcli/rest.js';
import type { CloudCliEvent, SessionChannel } from '../src/cloudcli/socket.js';
import { iso, openDb, type Db } from '../src/db.js';
import { HubEvents } from '../src/events.js';
import type { Logger } from '../src/log.js';
import type { Notifier, Ping } from '../src/telegram.js';

export const silentLog: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** Stands in for CloudCLI's chat socket: records frames, lets tests inject events. */
export class FakeChannel extends EventEmitter implements SessionChannel {
  connected = true;
  frames: Record<string, unknown>[] = [];
  messages: Array<{ sessionId: string; content: string; options: Record<string, unknown> }> = [];
  /** Session ids whose next sendMessage is refused with RUN_IN_PROGRESS. */
  busy = new Set<string>();

  send(frame: Record<string, unknown>): void {
    if (!this.connected) {
      throw new Error('not connected');
    }
    this.frames.push(frame);
  }

  async sendMessage(sessionId: string, content: string, options: Record<string, unknown>): Promise<void> {
    if (this.busy.has(sessionId)) {
      throw Object.assign(new Error('already has a run in progress'), { code: 'RUN_IN_PROGRESS' });
    }
    this.messages.push({ sessionId, content, options });
  }

  /** Messages steered into a running turn; sessions in `noSteer` answer `unavailable`. */
  steered: Array<{ sessionId: string; content: string; options: Record<string, unknown> }> = [];
  noSteer = new Set<string>();
  async steerMessage(sessionId: string, content: string, options: Record<string, unknown>): Promise<'accepted' | 'unavailable'> {
    if (this.noSteer.has(sessionId)) {
      return 'unavailable';
    }
    this.steered.push({ sessionId, content, options });
    return 'accepted';
  }

  subscribed: string[] = [];
  subscribe(ids: string[] = []): void {
    this.subscribed.push(...ids);
  }

  framesOfType(type: string) {
    return this.frames.filter((frame) => frame.type === type);
  }
}

export class RecordingNotifier implements Notifier {
  pings: Ping[] = [];
  async notify(ping: Ping): Promise<void> {
    this.pings.push(ping);
  }
}

export class FakeClock {
  constructor(public now = Date.parse('2026-12-02T10:00:00.000Z')) {}
  read = (): number => this.now;
  advance(ms: number): void {
    this.now += ms;
  }
}

export function memoryDb(): Db {
  return openDb(':memory:');
}

/** Registers a hub session (thread + thread_session) the way ThreadService.start would. */
export function addHubSession(db: Db, opts: { sessionId: string; agent?: 'claude' | 'codex'; folder?: string; cardId?: string | null; hubRef?: string }) {
  const now = iso(Date.now());
  const threadId = `thread-${opts.sessionId}`;
  const threadSessionId = `ts-${opts.sessionId}`;
  db.prepare(`INSERT INTO threads (id, kind, title, folder, card_id, active_session_id, created_at, updated_at)
              VALUES (?, 'worker', 'Test thread', ?, ?, ?, ?, ?)`)
    .run(threadId, opts.folder ?? '/tmp', opts.cardId ?? null, threadSessionId, now, now);
  db.prepare(`INSERT INTO thread_sessions (id, thread_id, ordinal, cloudcli_session_id, agent, permission_mode, hub_ref, created_at)
              VALUES (?, ?, 1, ?, ?, ?, ?, ?)`)
    .run(threadSessionId, threadId, opts.sessionId, opts.agent ?? 'claude', opts.agent === 'codex' ? 'acceptEdits' : 'default',
      opts.hubRef ?? `hub_${opts.sessionId}`, now);
  return { threadId, threadSessionId, hubRef: opts.hubRef ?? `hub_${opts.sessionId}` };
}

export function addCard(db: Db, id = 'card-1') {
  const now = iso(Date.now());
  db.prepare(`INSERT INTO boards (id, name, folder, card_prefix, created_at, updated_at) VALUES ('board-1', 'Test board', '/tmp', 'TB', ?, ?)
              ON CONFLICT DO NOTHING`).run(now, now);
  db.prepare(`INSERT INTO cards (id, board_id, key, title, "column", position, created_by, created_at, updated_at)
              VALUES (?, 'board-1', 'TB-1', 'Test card', 'picked_up', 1, 'user', ?, ?)`).run(id, now, now);
  return id;
}

export type Harness = {
  db: Db;
  channel: FakeChannel;
  notifier: RecordingNotifier;
  clock: FakeClock;
  events: HubEvents;
  service: ApprovalService;
  actions: ApprovableAction[];
  running: Set<string>;
  emit: (event: CloudCliEvent) => Promise<void>;
};

export function harness(opts: { timeoutMinutes?: number; runResult?: ApprovableResult; db?: Db; clock?: FakeClock; folder?: string; lastActiveAt?: () => number } = {}): Harness {
  const db = opts.db ?? memoryDb();
  const channel = new FakeChannel();
  const notifier = new RecordingNotifier();
  const clock = opts.clock ?? new FakeClock();
  const events = new HubEvents();
  const actions: ApprovableAction[] = [];
  const running = new Set<string>();
  const service = new ApprovalService({
    db, channel, notifier, events, log: silentLog, clock: clock.read,
    rest: {
      session: async (sessionId: string) => ({ sessionId, provider: 'claude', summary: `Session ${sessionId}`, project: null }),
      activeModel: async () => ({ model: null, effort: null, permissionMode: 'default' }),
      running: async () => [...running].map((sessionId) => ({ sessionId, provider: 'claude', startedAt: 0, lastSeq: 0 })),
    },
    timeoutMinutes: () => opts.timeoutMinutes ?? 15,
    runAction: async (action) => {
      actions.push(action);
      return opts.runResult ?? { exitCode: 0, signal: null, stdout: 'pushed', stderr: '', timedOut: false, durationMs: 5 };
    },
    folderFor: () => opts.folder ?? process.cwd(),
    ...(opts.lastActiveAt ? { lastActiveAt: opts.lastActiveAt } : {}),
  });
  return { db, channel, notifier, clock, events, service, actions, running, emit: (event) => service.onEvent(event) };
}

export function prompt(sessionId: string, requestId: string, input: unknown, at: number, toolName = 'Bash'): CloudCliEvent {
  return { kind: 'permission_request', sessionId, requestId, toolName, input, timestamp: new Date(at).toISOString() };
}

// ── Chats (M3) ───────────────────────────────────────────────────────────────

type FakeSession = {
  provider: string;
  folder: string | null;
  title: string;
  lastActivity: string;
  messages: HistoryMessage[];
  mode: string;
};

/** Stands in for CloudCLI's REST API in chat tests: sessions, history, models, scheduling, uploads. */
export class FakeCloudCli {
  sessions = new Map<string, FakeSession>();
  runningList: RunningSession[] = [];
  scheduled: ScheduledMessage[] = [];
  uploads: Array<{ name: string; mimeType: string; size: number }> = [];
  cleared: string[] = [];
  created: Array<{ provider: string; projectPath: string; initialMessage: string; model?: string; effort?: string; permissionMode?: string }> = [];
  claudeAuthenticated = false;
  private counter = 0;

  addSession(id: string, opts: Partial<FakeSession> & { provider: string }): void {
    this.sessions.set(id, {
      folder: null, title: `Session ${id}`, lastActivity: new Date(Date.now() - this.sessions.size * 60_000).toISOString(), messages: [], mode: 'default',
      ...opts,
    });
  }

  say(id: string, role: 'user' | 'assistant', content: string): void {
    const session = this.sessions.get(id)!;
    this.counter += 1;
    session.messages.push({ id: `m${this.counter}`, sessionId: id, timestamp: new Date(Date.now() + this.counter).toISOString(), provider: session.provider,
      kind: 'text', role, content });
  }

  private projectId(folder: string) {
    return `p:${folder}`;
  }

  async projects(): Promise<CloudCliProject[]> {
    const folders = [...new Set([...this.sessions.values()].map((session) => session.folder).filter((folder): folder is string => folder !== null))];
    return folders.map((folder) => ({ projectId: this.projectId(folder), path: folder, fullPath: folder, displayName: folder.split('/').at(-1)! }));
  }

  async recentSessions(): Promise<RecentSession[]> {
    return [...this.sessions].map(([sessionId, session]) => ({
      sessionId, provider: session.provider, projectId: session.folder ? this.projectId(session.folder) : null, sessionTitle: session.title, lastActivity: session.lastActivity,
    })).sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  }

  async messages(sessionId: string, limit: number, offset: number): Promise<HistoryPage> {
    const all = this.sessions.get(sessionId)?.messages ?? [];
    const end = Math.max(0, all.length - offset);
    const start = Math.max(0, end - limit);
    return { messages: all.slice(start, end), total: all.length, hasMore: start > 0, offset, limit };
  }

  async tokenUsage(): Promise<TokenUsage> {
    return { used: 12_345, total: 200_000 };
  }

  async models(provider: string): Promise<ModelOption[]> {
    return provider === 'claude'
      ? [{ value: 'sonnet', label: 'Sonnet', description: 'Everyday', effort: { default: 'high', values: [{ value: 'low' }, { value: 'high' }] } },
        { value: 'haiku', label: 'Haiku', description: 'Fast', effort: { default: 'low', values: [{ value: 'low' }] } }]
      : [{ value: 'gpt-6-sol', label: 'GPT-6 Sol', description: 'Workhorse', effort: { default: 'medium', values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] } }];
  }

  async capabilities(): Promise<ProviderCapabilities[]> {
    return [
      { provider: 'claude', permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'], defaultPermissionMode: 'default', supportsContextClearing: true },
      { provider: 'codex', permissionModes: ['default', 'acceptEdits', 'bypassPermissions'], defaultPermissionMode: 'default', supportsContextClearing: false },
    ];
  }

  async authStatus(provider: string): Promise<AuthStatus> {
    return provider === 'claude'
      ? { installed: true, authenticated: this.claudeAuthenticated, email: this.claudeAuthenticated ? 'me@example.com' : null, method: null }
      : { installed: true, authenticated: true, email: 'me@example.com', method: 'credentials_file' };
  }

  async clearContext(sessionId: string): Promise<unknown> {
    this.cleared.push(sessionId);
    return {};
  }

  async scheduledMessages(sessionId: string): Promise<ScheduledMessage[]> {
    return this.scheduled.filter((message) => message.sessionId === sessionId);
  }

  async scheduleMessage(input: { sessionId: string; content: string; scheduledFor: string; options: Record<string, unknown> }): Promise<ScheduledMessage> {
    this.counter += 1;
    const message = { id: `sched-${this.counter}`, status: 'pending', ...input };
    this.scheduled.push(message);
    return message;
  }

  async cancelScheduledMessage(id: string): Promise<unknown> {
    const message = this.scheduled.find((entry) => entry.id === id);
    if (message) {
      message.status = 'cancelled';
    }
    return {};
  }

  async uploadAttachment(name: string, mimeType: string, bytes: Buffer): Promise<StoredAttachment> {
    this.uploads.push({ name, mimeType, size: bytes.length });
    return { path: `/assets/${name}`, name, mimeType, size: bytes.length };
  }

  async running(): Promise<RunningSession[]> {
    return this.runningList;
  }

  /** Archived (hidden) sessions keep their data here, out of the lists, until restored or deleted. */
  archived = new Map<string, FakeSession>();
  deleted: string[] = [];

  async archiveSession(sessionId: string): Promise<unknown> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new CloudCliError(404, 'session not found');
    }
    this.sessions.delete(sessionId);
    this.archived.set(sessionId, session);
    return {};
  }

  async restoreSession(sessionId: string): Promise<unknown> {
    const session = this.archived.get(sessionId);
    if (!session) {
      throw new CloudCliError(404, 'session not found');
    }
    this.archived.delete(sessionId);
    this.sessions.set(sessionId, session);
    return {};
  }

  async deleteSession(sessionId: string): Promise<unknown> {
    if (!this.sessions.delete(sessionId) && !this.archived.delete(sessionId)) {
      throw new CloudCliError(404, 'session not found');
    }
    this.deleted.push(sessionId);
    return {};
  }

  async archivedSessions(): Promise<ArchivedSession[]> {
    return [...this.archived].map(([sessionId, session]) => ({
      sessionId, provider: session.provider, projectPath: session.folder, sessionTitle: sessionId, lastActivity: session.lastActivity,
    }));
  }

  async session(sessionId: string): Promise<SessionDetails> {
    const session = this.sessions.get(sessionId) ?? this.archived.get(sessionId);
    if (!session) {
      throw new CloudCliError(404, 'session not found');
    }
    return { sessionId, provider: session.provider, summary: session.title, project: session.folder ? { path: session.folder, fullPath: session.folder, displayName: '' } : null };
  }

  async activeModel(_provider: string, sessionId: string) {
    return { model: null, effort: null, permissionMode: this.sessions.get(sessionId)?.mode ?? 'default' };
  }

  async createSession(input: { provider: string; projectPath: string; initialMessage: string; model?: string; effort?: string; permissionMode?: string }) {
    this.counter += 1;
    const sessionId = `new-${this.counter}`;
    this.created.push(input);
    this.addSession(sessionId, { provider: input.provider, folder: input.projectPath, title: input.initialMessage, lastActivity: new Date().toISOString() });
    return { sessionId };
  }
}
