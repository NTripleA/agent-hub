/**
 * Switching agents inside a chat (BUILD-PLAN.md section 5, linked sessions).
 *
 * 1. You pick the other agent. The hub asks the current session for a summary
 *    in a fixed template; its final text block becomes the handoff (`ready`).
 * 2. You read it, and can edit it.
 * 3. Send: forward starts a new session in the same folder with the summary
 *    as its first message; return resumes the earlier session of that agent
 *    (same CloudCLI id) with the summary as its next message.
 *
 * A model or effort change within one agent is not a handoff; the selection
 * just changes.
 */
import { ConflictError, NotFoundError } from './approvals/service.js';
import type { CloudCliEvent, SessionChannel } from './cloudcli/socket.js';
import type { Agent, HandoffView, Selection } from './contract.js';
import { iso, newId, type Clock, type Db } from './db.js';
import type { HubEvents } from './events.js';
import type { LiveSessions } from './live.js';
import type { Logger } from './log.js';
import type { ThreadService, ThreadSessionRow } from './threads.js';

export type HandoffRow = {
  id: string;
  thread_id: string;
  from_session_id: string;
  to_session_id: string | null;
  direction: 'forward' | 'return';
  summary_md: string;
  edited_by_user: number;
  status: HandoffView['status'];
  to_agent: Agent;
  selection_json: string;
  error: string | null;
  created_at: string;
  sent_at: string | null;
};

const LABEL: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex' };

export const HANDOFF_MARK = '[Agent Hub handoff]';

export function summaryRequest(direction: 'forward' | 'return', to: Agent): string {
  const intro = direction === 'forward'
    ? `The user is moving this conversation to ${LABEL[to]}, which will continue it in a new session in this same folder. Write a handoff summary for it.`
    : `The user is switching this conversation back to ${LABEL[to]}, which worked on it before you. Write a summary of what happened since it handed over.`;
  return [
    `${HANDOFF_MARK} ${intro}`,
    'Use exactly these headings, each followed by short bullet points: Goal, Decided, Branch, Open questions, Files.',
    'Branch: the current git branch, or "none". Files: the files that matter, one line each.',
    'Don\'t run tools or change anything. Reply with the summary only.',
  ].join('\n');
}

export function forwardMessage(from: Agent, summary: string, goal: string): string {
  return [
    `${HANDOFF_MARK} You're continuing a conversation the user had with ${LABEL[from]} in this folder. Its handoff summary:`,
    '',
    summary.trim(),
    '',
    `The chat's title: ${goal}`,
    '',
    'Reply with a short confirmation of what you understood, then wait for the user\'s next message.',
  ].join('\n');
}

export function returnMessage(from: Agent, summary: string): string {
  return [
    `${HANDOFF_MARK} You're back in this conversation. Meanwhile ${LABEL[from]} worked on it. Its summary:`,
    '',
    summary.trim(),
    '',
    'Reply with a short confirmation, then wait for the user\'s next message.',
  ].join('\n');
}

export function handoffView(row: HandoffRow, session: (id: string) => ThreadSessionRow | null): HandoffView {
  const from = session(row.from_session_id);
  const to = row.to_session_id ? session(row.to_session_id) : null;
  return {
    id: row.id,
    direction: row.direction,
    fromSessionId: from?.cloudcli_session_id ?? '',
    fromAgent: from?.agent ?? 'claude',
    toSessionId: to?.cloudcli_session_id ?? null,
    toAgent: row.to_agent,
    summary: row.summary_md,
    editedByUser: row.edited_by_user === 1,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
    sentAt: row.sent_at,
  };
}

export type HandoffDeps = {
  db: Db;
  threads: ThreadService;
  channel: SessionChannel;
  live: LiveSessions;
  events: HubEvents;
  log: Logger;
  /** The latest assistant text in history, when the live run didn't carry it. */
  lastTextFromHistory: (cloudcliSessionId: string) => Promise<string | null>;
  /** Throws a ChatConflict when the session is busy or has background work. */
  guardIdle: (cloudcliSessionId: string, force: boolean) => Promise<void>;
  /** The thread's active session, adopting a bare CloudCLI session first. */
  activeRow: (cloudcliSessionId: string) => Promise<ThreadSessionRow>;
  clock?: Clock;
};

export class HandoffService {
  /** CloudCLI session id → the handoff whose summary it is writing. */
  private readonly drafting = new Map<string, string>();
  private readonly clock: Clock;

  constructor(private readonly deps: HandoffDeps) {
    this.clock = deps.clock ?? Date.now;
    deps.channel.on('event', (event: CloudCliEvent) => {
      if (event.kind === 'complete' && event.sessionId && this.drafting.has(event.sessionId)) {
        void this.collect(event.sessionId, event).catch((error: unknown) => deps.log.error('handoff summary failed', { error }));
      }
    });
  }

  /** After a restart the run that was writing a summary is no longer watched; say so rather than wait forever. */
  recover(): void {
    const result = this.deps.db.prepare("UPDATE handoffs SET status = 'failed', error = ? WHERE status = 'drafting'")
      .run('hub-helper restarted while the summary was being written. Try the switch again.');
    if (result.changes > 0) {
      this.deps.log.warn('handoffs interrupted by a restart', { count: result.changes });
    }
  }

  get(id: string): HandoffRow {
    const row = this.deps.db.prepare('SELECT * FROM handoffs WHERE id = ?').get(id) as HandoffRow | undefined;
    if (!row) {
      throw new NotFoundError('handoff not found');
    }
    return row;
  }

  view(id: string): HandoffView {
    return handoffView(this.get(id), (sessionId) => this.deps.threads.sessionById(sessionId));
  }

  async start(cloudcliSessionId: string, input: { toAgent: Agent } & Selection): Promise<HandoffView> {
    const { db, threads } = this.deps;
    const row = await this.deps.activeRow(cloudcliSessionId);
    if (row.agent === input.toAgent) {
      throw new ConflictError(`This chat is already on ${LABEL[row.agent]}. A model or effort change doesn't need a handoff.`);
    }
    await this.deps.guardIdle(row.cloudcli_session_id, false);
    // An earlier session of the target agent means "switch back": it resumes with the same CloudCLI id.
    const target = threads.sessionsOf(row.thread_id).filter((session) => session.agent === input.toAgent).at(-1) ?? null;
    const direction = target ? 'return' : 'forward';
    const id = newId(this.clock());
    db.transaction(() => {
      db.prepare("UPDATE handoffs SET status = 'discarded' WHERE thread_id = ? AND status = 'ready'").run(row.thread_id);
      db.prepare(`INSERT INTO handoffs (id, thread_id, from_session_id, to_session_id, direction, status, to_agent, selection_json, created_at)
                  VALUES (?, ?, ?, ?, ?, 'drafting', ?, ?, ?)`)
        .run(id, row.thread_id, row.id, target?.id ?? null, direction, input.toAgent,
          JSON.stringify({ model: input.model, effort: input.effort, permissionMode: input.permissionMode }), iso(this.clock()));
    })();
    this.drafting.set(row.cloudcli_session_id, id);
    try {
      await threads.send(row, summaryRequest(direction, input.toAgent));
    } catch (error) {
      this.drafting.delete(row.cloudcli_session_id);
      this.fail(id, `Couldn't ask ${LABEL[row.agent]} for the summary: ${(error as Error).message}`);
      throw error;
    }
    this.publish(id);
    return this.view(id);
  }

  /** The summary run ended: its final text is the handoff. */
  private async collect(cloudcliSessionId: string, complete: CloudCliEvent): Promise<void> {
    const id = this.drafting.get(cloudcliSessionId)!;
    this.drafting.delete(cloudcliSessionId);
    if (this.get(id).status !== 'drafting') {
      return;
    }
    if (complete.aborted === true) {
      this.fail(id, 'The summary was stopped before it finished.');
      return;
    }
    const text = this.deps.live.lastAssistantText(cloudcliSessionId) ?? await this.deps.lastTextFromHistory(cloudcliSessionId);
    if (!text?.trim()) {
      this.fail(id, 'The agent finished without writing a summary. Try again, or write one yourself.');
      return;
    }
    this.deps.db.prepare("UPDATE handoffs SET summary_md = ?, status = 'ready' WHERE id = ? AND status = 'drafting'").run(text.trim(), id);
    this.publish(id);
  }

  edit(id: string, summary: string): HandoffView {
    const row = this.get(id);
    if (row.status !== 'ready' && row.status !== 'failed') {
      throw new ConflictError(row.status === 'drafting' ? 'The summary is still being written.' : `This handoff is ${row.status}.`);
    }
    // Editing a failed one turns it into a summary you wrote yourself.
    this.deps.db.prepare("UPDATE handoffs SET summary_md = ?, edited_by_user = 1, status = 'ready', error = NULL WHERE id = ?").run(summary, id);
    this.publish(id);
    return this.view(id);
  }

  async send(id: string): Promise<{ sessionId: string; handoff: HandoffView }> {
    const { db, threads } = this.deps;
    const row = this.get(id);
    if (row.status !== 'ready') {
      throw new ConflictError(row.status === 'drafting' ? 'The summary is still being written.' : `This handoff is ${row.status}.`);
    }
    if (!row.summary_md.trim()) {
      throw new ConflictError('The summary is empty.');
    }
    const thread = threads.thread(row.thread_id)!;
    if (thread.active_session_id !== row.from_session_id) {
      throw new ConflictError('The chat moved on since this summary was written. Start the switch again.');
    }
    const from = threads.sessionById(row.from_session_id)!;
    await this.deps.guardIdle(from.cloudcli_session_id, false);
    const selection = JSON.parse(row.selection_json) as Selection;

    let target: ThreadSessionRow;
    if (row.direction === 'forward') {
      target = await threads.addSession(thread.id, {
        agent: row.to_agent, model: selection.model, effort: selection.effort, permissionMode: selection.permissionMode, handoffId: id,
      });
      await threads.send(target, forwardMessage(from.agent, row.summary_md, thread.title));
    } else {
      target = threads.sessionById(row.to_session_id!)!;
      await this.deps.guardIdle(target.cloudcli_session_id, false);
      threads.setSelection(target.id, selection);
      await threads.send(threads.sessionById(target.id)!, returnMessage(from.agent, row.summary_md));
    }
    db.transaction(() => {
      threads.setActiveSession(thread.id, target.id);
      db.prepare("UPDATE handoffs SET status = 'sent', to_session_id = ?, sent_at = ? WHERE id = ?").run(target.id, iso(this.clock()), id);
    })();
    this.deps.log.info('handoff sent', { threadId: thread.id, direction: row.direction, to: row.to_agent });
    this.publish(id);
    this.deps.events.publish({ type: 'thread.changed', id: thread.id });
    this.deps.events.publish({ type: 'chats.changed' });
    return { sessionId: target.cloudcli_session_id, handoff: this.view(id) };
  }

  discard(id: string): HandoffView {
    const row = this.get(id);
    if (row.status === 'sent') {
      throw new ConflictError('This handoff was already sent.');
    }
    this.deps.db.prepare("UPDATE handoffs SET status = 'discarded' WHERE id = ?").run(id);
    for (const [sessionId, handoffId] of this.drafting) {
      if (handoffId === id) {
        this.drafting.delete(sessionId);
      }
    }
    this.publish(id);
    return this.view(id);
  }

  private fail(id: string, error: string): void {
    this.deps.db.prepare("UPDATE handoffs SET status = 'failed', error = ? WHERE id = ?").run(error, id);
    this.publish(id);
  }

  private publish(id: string): void {
    const row = this.get(id);
    this.deps.events.publish({ type: 'handoff.changed', id, threadId: row.thread_id });
  }
}
