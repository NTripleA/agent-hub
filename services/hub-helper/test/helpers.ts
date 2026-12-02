import { EventEmitter } from 'node:events';

import type { ApprovableAction, ApprovableResult } from '../src/approvals/approvable.js';
import { ApprovalService } from '../src/approvals/service.js';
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

  subscribe(): void {}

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

export function harness(opts: { timeoutMinutes?: number; runResult?: ApprovableResult; db?: Db; clock?: FakeClock; folder?: string } = {}): Harness {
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
  });
  return { db, channel, notifier, clock, events, service, actions, running, emit: (event) => service.onEvent(event) };
}

export function prompt(sessionId: string, requestId: string, input: unknown, at: number, toolName = 'Bash'): CloudCliEvent {
  return { kind: 'permission_request', sessionId, requestId, toolName, input, timestamp: new Date(at).toISOString() };
}
