/**
 * The approval flow (BUILD-PLAN.md section 4).
 *
 * Claude (live prompts):
 *   prompt → `live` (inbox item, Telegram ping)
 *     answered in time → `done` (allow) / `rejected` (deny)
 *     unanswered at timeout_at → chat.abort → `interrupting` → turn ends → `waiting` (card → Needs you)
 *       approve → grant for this exact action → "approved, continue" to the SAME session → `resuming`
 *         the resumed turn re-asks the same action → answered allow automatically, grant consumed
 *         resumed turn ends → `done` (an unused grant expires with it)
 *       send back → feedback to the same session → `rejected`
 * Codex (no live prompts): request_approval → `waiting`; approve → hub-helper runs the command once
 * (approvable.ts) → output to the same session as its next message → `done`.
 *
 * Timing guarantee: timeout_at is counted from CloudCLI's own receivedAt, is
 * stored, is enforced by a per-approval timer and a 15 s sweep, and overdue
 * approvals are interrupted as soon as hub-helper (re)starts.
 */
import type { CloudCliRest } from '../cloudcli/rest.js';
import type { ChatSubscribed, CloudCliEvent, PendingPermission, SessionChannel } from '../cloudcli/socket.js';
import { iso, newId, type Clock, type Db } from '../db.js';
import type { HubEvents } from '../events.js';
import type { Logger } from '../log.js';
import type { RememberScope } from '../contract.js';
import type { Notifier } from '../telegram.js';
import { actionHash, summarizeAction } from './action.js';
import { addRules, HUB_AUTO, rememberOffer, storedRules } from '../rules.js';
import { allowedByRules, autoDecision } from './policy.js';
import { allowedToolsOf, hubSendOptions } from '../session-options.js';
import { parseApprovable, parseInstall, runApprovable, type ApprovableAction, type ApprovableResult, type InstallRequest } from './approvable.js';

export type ApprovalStatus = 'live' | 'interrupting' | 'waiting' | 'resuming' | 'done' | 'rejected' | 'expired' | 'cancelled';

export type ApprovalRow = {
  id: string;
  cloudcli_session_id: string;
  thread_session_id: string | null;
  card_id: string | null;
  agent: 'claude' | 'codex';
  source: 'live_prompt' | 'agent_request';
  cloudcli_request_id: string | null;
  tool_name: string;
  input_json: string;
  action_hash: string;
  summary: string;
  reason: string | null;
  interruptible: number;
  status: ApprovalStatus;
  received_at: string;
  timeout_at: string | null;
  decision: 'allow' | 'deny' | null;
  decided_via: string | null;
  feedback: string | null;
  result_json: string | null;
  created_at: string;
  interrupted_at: string | null;
  decided_at: string | null;
  finished_at: string | null;
};

type InboxRow = {
  id: string;
  kind: 'approval' | 'review' | 'question' | 'error';
  approval_id: string | null;
  card_id: string | null;
  cloudcli_session_id: string | null;
  title: string;
  status: 'open' | 'snoozed' | 'resolved';
  purpose: 'spec_review' | 'stage_review' | null;
};

type ThreadSessionRow = {
  id: string;
  thread_id: string;
  cloudcli_session_id: string;
  agent: 'claude' | 'codex';
  permission_mode: string | null;
  allowed_tools_json?: string | null;
  hub_ref: string;
};

/** A request the caller can't make in the current state; maps to HTTP 409. */
export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export type Via = 'desktop' | 'phone' | 'api' | 'telegram';

export type ApprovalDeps = {
  db: Db;
  channel: SessionChannel;
  rest: Pick<CloudCliRest, 'session' | 'activeModel' | 'running'>;
  notifier: Notifier;
  events: HubEvents;
  log: Logger;
  clock?: Clock;
  /** Minutes before an unanswered live prompt in a hub session is interrupted. */
  timeoutMinutes: () => number;
  runAction?: (action: ApprovableAction) => Promise<ApprovableResult>;
  /** A board's registered upload scripts for the card a session works on (D2). */
  uploadScriptsFor?: (cardId: string | null) => string[];
  /** Folder a session works in; Codex approvals run there. */
  folderFor?: (threadSessionId: string) => string | null;
  /**
   * A review the dispatcher filed itself (a spec, or a stage that asked for review) was approved. The stage is over, so
   * the agent isn't messaged; the dispatcher moves the card instead (BUILD-PLAN.md section 6).
   */
  onStageApproved?: (item: { id: string; cardId: string; purpose: 'spec_review' | 'stage_review'; feedback: string | null }) => void;
  /** Right before the hub runs an approved Codex action: the dispatcher commits the card's work first (Codex can't write .git). */
  beforeAction?: (approval: { cardId: string | null; cloudcliSessionId: string }) => void;
  /** Minutes an approval waits before Telegram pings about it (Settings; default 5). */
  pingDelayMinutes?: () => number;
  /** When you last had the hub open and in front of you (ms), or 0. A ping waits while you're there. */
  lastActiveAt?: () => number;
};

/** You count as looking at the hub for this long after its last "I'm here" from a focused page. */
const PRESENT_MS = 60_000;

const SWEEP_MS = 15_000;
const GRANT_LIFETIME_MS = 30 * 60_000;
const INTERRUPT_STUCK_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' } as const;

export class ApprovalService {
  private readonly clock: Clock;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly pinged = new Set<string>();
  private readonly titles = new Map<string, string>();
  private readonly listeners: Array<() => void> = [];

  constructor(private readonly deps: ApprovalDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  start(): void {
    const onEvent = (event: CloudCliEvent) => this.guard('event', () => this.onEvent(event));
    const onSubscribed = (subscribed: ChatSubscribed) => this.guard('subscribed', () => this.onSubscribed(subscribed));
    const onOpen = () => this.guard('sweep', () => this.sweep());
    this.deps.channel.on('event', onEvent);
    this.deps.channel.on('subscribed', onSubscribed);
    this.deps.channel.on('open', onOpen);
    this.listeners.push(
      () => this.deps.channel.off('event', onEvent),
      () => this.deps.channel.off('subscribed', onSubscribed),
      () => this.deps.channel.off('open', onOpen),
    );
    for (const approval of this.all("SELECT * FROM approvals WHERE status = 'live' AND timeout_at IS NOT NULL")) {
      this.schedule(approval);
    }
    this.sweepTimer = setInterval(() => this.guard('sweep', () => this.sweep()), SWEEP_MS);
    this.sweepTimer.unref();
    void this.guard('sweep', () => this.sweep());
  }

  stop(): void {
    for (const off of this.listeners.splice(0)) {
      off();
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
    }
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  // ── inbound from CloudCLI ─────────────────────────────────────────────────

  async onEvent(event: CloudCliEvent): Promise<void> {
    const sessionId = typeof event.sessionId === 'string' ? event.sessionId : null;
    switch (event.kind) {
      case 'permission_request':
        if (sessionId && typeof event.requestId === 'string' && typeof event.toolName === 'string') {
          const receivedAt = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : this.clock();
          await this.onPrompt({ requestId: event.requestId, toolName: event.toolName, input: event.input, sessionId,
            receivedAt: Number.isFinite(receivedAt) ? receivedAt : this.clock() });
        }
        return;
      case 'permission_resolved':
        if (typeof event.requestId === 'string') {
          this.onResolvedElsewhere(event.requestId);
        }
        return;
      case 'permission_cancelled':
        if (typeof event.requestId === 'string') {
          this.onCancelled(event.requestId, String(event.reason ?? ''));
        }
        return;
      case 'complete':
        if (sessionId) {
          await this.onComplete(sessionId);
        }
        return;
      default:
    }
  }

  async onSubscribed(subscribed: ChatSubscribed): Promise<void> {
    const pending = new Set<string>();
    for (const prompt of subscribed.pendingPermissions ?? []) {
      pending.add(prompt.requestId);
      await this.onPrompt(this.fromPending(prompt, subscribed.sessionId));
    }
    // Live approvals CloudCLI no longer has: answered while we were away, or the turn ended (e.g. CloudCLI restarted).
    for (const approval of this.all("SELECT * FROM approvals WHERE cloudcli_session_id = ? AND status = 'live'", subscribed.sessionId)) {
      if (approval.cloudcli_request_id && pending.has(approval.cloudcli_request_id)) {
        continue;
      }
      if (subscribed.isProcessing) {
        this.finish(approval, 'done', { decided_via: 'cloudcli' });
      } else if (approval.interruptible) {
        this.toWaiting(approval, 'the turn ended before the prompt was answered');
      } else {
        this.finish(approval, 'cancelled', {});
      }
    }
  }

  private fromPending(prompt: PendingPermission, sessionId: string) {
    const receivedAt = Date.parse(prompt.receivedAt);
    return { requestId: prompt.requestId, toolName: prompt.toolName, input: prompt.input, sessionId,
      receivedAt: Number.isFinite(receivedAt) ? receivedAt : this.clock() };
  }

  private async onPrompt(prompt: { requestId: string; toolName: string; input: unknown; sessionId: string; receivedAt: number }): Promise<void> {
    const existing = this.one('SELECT * FROM approvals WHERE cloudcli_request_id = ?', prompt.requestId);
    if (existing) {
      // CloudCLI's receivedAt (from a subscribe) is authoritative; never give a prompt extra time.
      if (existing.status === 'live' && existing.interruptible && prompt.receivedAt < Date.parse(existing.received_at)) {
        const timeoutAt = prompt.receivedAt + this.deps.timeoutMinutes() * 60_000;
        this.run('UPDATE approvals SET received_at = ?, timeout_at = ? WHERE id = ?', iso(prompt.receivedAt), iso(timeoutAt), existing.id);
        this.schedule({ ...existing, timeout_at: iso(timeoutAt) });
      }
      return;
    }

    const hash = actionHash(prompt.toolName, prompt.input);
    const grant = this.deps.db.prepare(`SELECT g.id, g.approval_id FROM grants g
        WHERE g.cloudcli_session_id = ? AND g.tool_name = ? AND g.action_hash = ? AND g.consumed_at IS NULL AND g.expires_at > ?
        ORDER BY g.expires_at LIMIT 1`).get(prompt.sessionId, prompt.toolName, hash, iso(this.clock())) as
      { id: string; approval_id: string } | undefined;
    if (grant) {
      this.deps.channel.send({ type: 'chat.permission-response', requestId: prompt.requestId, allow: true });
      this.run('UPDATE grants SET consumed_at = ?, consumed_request_id = ? WHERE id = ?', iso(this.clock()), prompt.requestId, grant.id);
      this.deps.log.info('grant used: the approved action was allowed once', { approvalId: grant.approval_id });
      return;
    }

    const threadSession = this.threadSession(prompt.sessionId);
    if (threadSession && threadSession.agent === 'claude') {
      // Remembered "Always allow" rules, then "Auto · hub checks": the hub answers itself (approvals/policy.ts).
      const facts = { toolName: prompt.toolName, input: prompt.input, folder: this.deps.folderFor?.(threadSession.id) ?? null };
      const by = allowedByRules(facts, storedRules(this.deps.db, threadSession.thread_id)) ? 'a remembered rule'
        : threadSession.permission_mode === HUB_AUTO && autoDecision(facts).allow ? 'auto mode' : null;
      if (by) {
        this.deps.channel.send({ type: 'chat.permission-response', requestId: prompt.requestId, allow: true });
        this.deps.log.info(`allowed by ${by}`, { sessionId: prompt.sessionId, tool: prompt.toolName });
        return;
      }
    }
    const cardId = threadSession ? this.cardFor(threadSession.thread_id) : null;
    const interruptible = threadSession ? 1 : 0; // D9: chats the hub didn't start are pinged, never interrupted
    const id = newId(this.clock());
    const timeoutAt = interruptible ? iso(prompt.receivedAt + this.deps.timeoutMinutes() * 60_000) : null;
    const agent = (threadSession?.agent ?? 'claude') as 'claude' | 'codex';
    const summary = summarizeAction(prompt.toolName, prompt.input);
    this.deps.db.prepare(`INSERT INTO approvals (id, cloudcli_session_id, thread_session_id, card_id, agent, source, cloudcli_request_id,
        tool_name, input_json, action_hash, summary, interruptible, status, received_at, timeout_at, created_at)
        VALUES (?, ?, ?, ?, ?, 'live_prompt', ?, ?, ?, ?, ?, ?, 'live', ?, ?, ?)`)
      .run(id, prompt.sessionId, threadSession?.id ?? null, cardId, agent, prompt.requestId, prompt.toolName,
        JSON.stringify(prompt.input ?? null), hash, summary, interruptible, iso(prompt.receivedAt), timeoutAt, iso(this.clock()));
    const approval = this.mustGet(id);
    const title = await this.titleFor(prompt.sessionId, cardId);
    // Answered elsewhere while the title was looked up (seen live after a restart replayed a prompt): no Inbox item.
    if (this.mustGet(id).status !== 'live') {
      return;
    }
    this.createInboxItem(approval, `${AGENT_NAME[agent]} asks: ${summary}`, title);
    this.schedule(approval);
    this.publish(approval);
    // Telegram waits (pingOverdue): most prompts are answered within minutes, often while you're looking.
  }

  private onResolvedElsewhere(requestId: string): void {
    const approval = this.one("SELECT * FROM approvals WHERE cloudcli_request_id = ? AND status = 'live'", requestId);
    if (approval) {
      this.finish(approval, 'done', { decided_via: 'cloudcli' });
    }
  }

  private onCancelled(requestId: string, reason: string): void {
    const approval = this.one('SELECT * FROM approvals WHERE cloudcli_request_id = ?', requestId);
    if (!approval || approval.status !== 'live') {
      return; // `interrupting` becomes `waiting` when the turn's complete arrives
    }
    this.finish(approval, reason === 'timeout' ? 'expired' : 'cancelled', {});
  }

  private async onComplete(sessionId: string): Promise<void> {
    for (const approval of this.all("SELECT * FROM approvals WHERE cloudcli_session_id = ? AND status = 'interrupting'", sessionId)) {
      this.toWaiting(approval, `no answer in ${this.deps.timeoutMinutes()} min`);
    }
    for (const approval of this.all("SELECT * FROM approvals WHERE cloudcli_session_id = ? AND status = 'resuming'", sessionId)) {
      if (approval.source === 'live_prompt') {
        this.run('UPDATE grants SET expires_at = ? WHERE approval_id = ? AND consumed_at IS NULL', iso(this.clock()), approval.id);
        this.finish(approval, 'done', {});
      } else if (approval.result_json) {
        await this.deliverActionResult(approval);
      }
    }
    await this.deliverOutbox([sessionId]);
  }

  // ── timers ───────────────────────────────────────────────────────────────

  private schedule(approval: ApprovalRow): void {
    if (approval.status !== 'live' || !approval.timeout_at) {
      return;
    }
    clearTimeout(this.timers.get(approval.id));
    const delay = Math.min(Math.max(0, Date.parse(approval.timeout_at) - this.clock()), MAX_TIMER_MS);
    const timer = setTimeout(() => this.guard('timeout', () => this.sweep()), delay);
    timer.unref();
    this.timers.set(approval.id, timer);
  }

  /**
   * Telegram pings for approvals still open after the delay (default 5 min), and only while you're away from the hub:
   * a focused hub page within the last minute holds the ping until you leave. One ping per approval.
   */
  private async pingOverdue(now: number): Promise<void> {
    const delayMs = Math.max(0, this.deps.pingDelayMinutes?.() ?? 5) * 60_000;
    if (now - (this.deps.lastActiveAt?.() ?? 0) < PRESENT_MS) {
      return;
    }
    const due = this.all(`SELECT a.* FROM approvals a WHERE a.status IN ('live', 'interrupting', 'waiting') AND a.received_at <= ?
        AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = 'approval:' || a.id || ':asked' AND n.status = 'sent')
        AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = 'approval:' || a.id || ':paused' AND n.status = 'sent')`, iso(now - delayMs));
    for (const approval of due) {
      // Once per approval, even when Telegram isn't set up or failed (the notifier records and retries its own sends).
      if (this.pinged.has(approval.id)) {
        continue;
      }
      this.pinged.add(approval.id);
      const title = await this.titleFor(approval.cloudcli_session_id, approval.card_id);
      const waited = Math.max(1, Math.round((now - Date.parse(approval.received_at)) / 60_000));
      const need = approval.source === 'agent_request' ? `${AGENT_NAME[approval.agent]} paused for your OK · waiting ${waited} min`
        : approval.status === 'live' && approval.interruptible ? `approval waiting ${waited} min · pauses at ${this.deps.timeoutMinutes()} min`
        : `approval waiting ${waited} min`;
      await this.deps.notifier.notify({ dedupeKey: `approval:${approval.id}:asked`, targetKind: 'approval', targetId: approval.id, title, need,
        linkPath: `/inbox/${this.inboxIdFor(approval.id)}` });
    }
  }

  /** Inbox items still open for an approval that's already over (answered elsewhere, expired): resolved, so none stays stuck. */
  private settleFinishedItems(): void {
    const finished = this.deps.db.prepare(`SELECT a.id, a.status, a.decision, a.decided_via FROM approvals a JOIN inbox_items i ON i.approval_id = a.id
        WHERE i.status IN ('open', 'snoozed') AND a.status IN ('done', 'rejected', 'expired', 'cancelled')`).all() as
      Array<{ id: string; status: string; decision: string | null; decided_via: string | null }>;
    for (const approval of finished) {
      const resolution = approval.status === 'rejected' ? 'sent_back'
        : approval.status === 'done' && approval.decided_via !== 'cloudcli' && approval.decision !== 'deny' ? 'approved' : 'superseded';
      this.resolveInbox(approval.id, resolution, null);
    }
  }

  /** Interrupts overdue prompts, settles stuck interrupts, reopens snoozed items, retries pending deliveries. */
  async sweep(): Promise<void> {
    const now = this.clock();
    await this.pingOverdue(now);
    this.settleFinishedItems();
    for (const approval of this.all("SELECT * FROM approvals WHERE status = 'live' AND interruptible = 1 AND timeout_at <= ?", iso(now))) {
      this.interrupt(approval);
    }
    const stuck = this.all("SELECT * FROM approvals WHERE status = 'interrupting' AND interrupted_at <= ?", iso(now - INTERRUPT_STUCK_MS));
    if (stuck.length > 0) {
      const running = new Set((await this.deps.rest.running()).map((session) => session.sessionId));
      for (const approval of stuck) {
        if (!running.has(approval.cloudcli_session_id)) {
          this.toWaiting(approval, `no answer in ${this.deps.timeoutMinutes()} min`);
        } else {
          this.interrupt({ ...approval, status: 'live' });
        }
      }
    }
    for (const approval of this.all("SELECT * FROM approvals WHERE status = 'resuming' AND source = 'agent_request' AND result_json IS NOT NULL")) {
      await this.deliverActionResult(approval);
    }
    const waiting = this.deps.db.prepare('SELECT DISTINCT cloudcli_session_id AS id FROM inbox_items WHERE outbox_message IS NOT NULL AND outbox_sent_at IS NULL')
      .all() as Array<{ id: string }>;
    if (waiting.length > 0) {
      // Never send into a running turn: CloudCLI would refuse it, or stop background work.
      const running = new Set((await this.deps.rest.running()).map((session) => session.sessionId));
      await this.deliverOutbox(waiting.map((row) => row.id).filter((id) => !running.has(id)));
    }
    const reopened = this.deps.db.prepare("UPDATE inbox_items SET status = 'open', snoozed_until = NULL WHERE status = 'snoozed' AND snoozed_until <= ?")
      .run(iso(now));
    if (reopened.changes > 0) {
      this.deps.events.publish({ type: 'inbox.changed', id: '*', openCount: this.openCount() });
    }
  }

  private interrupt(approval: ApprovalRow): void {
    if (!this.deps.channel.connected) {
      return; // retried by the next sweep or on reconnect
    }
    try {
      this.deps.channel.send({ type: 'chat.abort', sessionId: approval.cloudcli_session_id });
    } catch (error) {
      this.deps.log.warn('could not interrupt the turn; will retry', { approvalId: approval.id, error });
      return;
    }
    this.run("UPDATE approvals SET status = 'interrupting', interrupted_at = ? WHERE id = ?", iso(this.clock()), approval.id);
    this.deps.log.info('approval unanswered: turn interrupted', { approvalId: approval.id });
    this.publish(this.mustGet(approval.id));
  }

  private toWaiting(approval: ApprovalRow, why: string): void {
    this.run("UPDATE approvals SET status = 'waiting' WHERE id = ?", approval.id);
    const updated = this.mustGet(approval.id);
    if (updated.card_id) {
      this.moveCardToNeedsYou(updated.card_id, 'approval', { approvalId: updated.id, why });
    }
    this.publish(updated);
    void this.titleFor(updated.cloudcli_session_id, updated.card_id).then((title) => this.deps.notifier.notify({
      dedupeKey: `approval:${updated.id}:paused`, targetKind: 'approval', targetId: updated.id, title,
      need: `paused (${why}) · waiting in Needs you`, linkPath: `/inbox/${this.inboxIdFor(updated.id)}` }));
  }

  // ── Codex requests (MCP request_approval) ────────────────────────────────

  /**
   * Records a Codex approval request from a hub session. Throws
   * NotApprovableError (approvable.ts) when the command isn't an approvable type.
   */
  async recordAgentRequest(threadSessionId: string, command: string, reason: string | null): Promise<ApprovalRow> {
    return this.recordAction(threadSessionId, reason, (folder, cardId) => parseApprovable(command, folder, this.deps.uploadScriptsFor?.(cardId) ?? []));
  }

  /** Codex asks to install dependencies (section 12): the hub builds the command from the request and runs it once you approve. */
  async recordInstallRequest(threadSessionId: string, request: InstallRequest, reason: string | null): Promise<ApprovalRow> {
    return this.recordAction(threadSessionId, reason, (folder) => parseInstall(request, folder));
  }

  private async recordAction(threadSessionId: string, reason: string | null, build: (folder: string, cardId: string | null) => ApprovableAction): Promise<ApprovalRow> {
    const threadSession = this.deps.db.prepare('SELECT * FROM thread_sessions WHERE id = ?').get(threadSessionId) as ThreadSessionRow | undefined;
    if (!threadSession) {
      throw new NotFoundError('unknown hub session');
    }
    const cardId = this.cardFor(threadSession.thread_id);
    const folder = this.deps.folderFor?.(threadSession.id);
    if (!folder) {
      throw new NotFoundError('the session has no working folder');
    }
    const action = build(folder, cardId);
    const id = newId(this.clock());
    const now = iso(this.clock());
    this.deps.db.prepare(`INSERT INTO approvals (id, cloudcli_session_id, thread_session_id, card_id, agent, source, tool_name, input_json,
        action_hash, summary, reason, interruptible, status, received_at, created_at)
        VALUES (?, ?, ?, ?, ?, 'agent_request', ?, ?, ?, ?, ?, 1, 'waiting', ?, ?)`)
      .run(id, threadSession.cloudcli_session_id, threadSession.id, cardId, threadSession.agent, action.kind,
        JSON.stringify(action), actionHash(action.kind, (action.steps ?? [action.argv]).flat()), action.summary, reason, now, now);
    const approval = this.mustGet(id);
    const title = await this.titleFor(threadSession.cloudcli_session_id, cardId);
    this.createInboxItem(approval, action.kind === 'install_deps'
      ? `${AGENT_NAME[threadSession.agent]} asks to install: ${action.packages?.length ? action.packages.join(', ') : `the ${action.manager} lockfile`}`
      : `${AGENT_NAME[threadSession.agent]} asks to run: ${action.summary}`, title);
    if (cardId) {
      this.moveCardToNeedsYou(cardId, 'approval', { approvalId: id });
    }
    this.publish(approval);
    return approval;
  }

  // ── your decisions ───────────────────────────────────────────────────────

  /** Allow or deny a prompt that is still live (before its timeout). */
  answerLive(approvalId: string, allow: boolean, message: string | null, via: Via, remember: RememberScope | null = null): ApprovalRow {
    const approval = this.get(approvalId);
    if (approval.status !== 'live' || !approval.cloudcli_request_id) {
      throw new ConflictError(`approval is ${approval.status}, not waiting for a live answer`);
    }
    if (allow && remember) {
      this.remember(approval, remember);
    }
    this.deps.channel.send({ type: 'chat.permission-response', requestId: approval.cloudcli_request_id, allow,
      ...(message ? { message } : {}) });
    const finished = this.finish(approval, allow ? 'done' : 'rejected', { decision: allow ? 'allow' : 'deny', decided_via: via, feedback: message });
    if (allow && remember) {
      this.answerCoveredPrompts(via);
    }
    return finished;
  }

  /** Answers Claude's AskUserQuestion: the picked labels (or typed text) per question go back as the tool's answers. */
  answerQuestions(approvalId: string, answers: Record<string, string>, via: Via): ApprovalRow {
    const approval = this.get(approvalId);
    if (approval.status !== 'live' || !approval.cloudcli_request_id || approval.tool_name !== 'AskUserQuestion') {
      throw new ConflictError(`this question is ${approval.status === 'live' ? 'not a question' : approval.status}`);
    }
    const input = JSON.parse(approval.input_json) as Record<string, unknown>;
    this.deps.channel.send({ type: 'chat.permission-response', requestId: approval.cloudcli_request_id, allow: true, updatedInput: { ...input, answers } });
    const summary = Object.entries(answers).map(([question, answer]) => `${question}: ${answer}`).join('\n');
    return this.finish(approval, 'done', { decision: 'allow', decided_via: via, feedback: summary || null });
  }

  /** Stores the rules "Always allow" offers for this approval (in its chat, or everywhere). */
  private remember(approval: ApprovalRow, scope: RememberScope): void {
    const offer = rememberOffer(this.deps.db, approval);
    if (!offer) {
      throw new ConflictError('This one can’t be always allowed: pushes, pull requests, uploads, installs and changes outside the folder always ask.');
    }
    const threadId = approval.thread_session_id
      ? (this.deps.db.prepare('SELECT thread_id FROM thread_sessions WHERE id = ?').get(approval.thread_session_id) as { thread_id: string } | undefined)?.thread_id ?? null
      : null;
    addRules(this.deps.db, scope, threadId, offer.rules, this.clock());
    this.deps.log.info('remembered permission rules', { scope, rules: offer.rules });
  }

  /** Other prompts already waiting that a rule just remembered now covers: allowed too. */
  private answerCoveredPrompts(via: Via): void {
    for (const other of this.all("SELECT * FROM approvals WHERE status = 'live' AND source = 'live_prompt' AND agent = 'claude' AND thread_session_id IS NOT NULL")) {
      const session = this.deps.db.prepare('SELECT thread_id FROM thread_sessions WHERE id = ?').get(other.thread_session_id) as { thread_id: string } | undefined;
      let input: unknown = null;
      try {
        input = JSON.parse(other.input_json);
      } catch {
        continue;
      }
      const facts = { toolName: other.tool_name, input, folder: this.deps.folderFor?.(other.thread_session_id!) ?? null };
      if (session && other.cloudcli_request_id && allowedByRules(facts, storedRules(this.deps.db, session.thread_id))) {
        this.deps.channel.send({ type: 'chat.permission-response', requestId: other.cloudcli_request_id, allow: true });
        this.finish(other, 'done', { decision: 'allow', decided_via: via });
      }
    }
  }

  /** "Approve and continue" from the inbox, for every kind of item. */
  async approve(inboxId: string, feedback: string | null, via: Via, remember: RememberScope | null = null): Promise<{ queued: boolean }> {
    const item = this.inboxItem(inboxId);
    if (item.kind === 'question') {
      throw new ConflictError('a question needs an answer, not an approval');
    }
    if (item.purpose && item.card_id) {
      if (item.status === 'resolved') {
        throw new ConflictError('item is already resolved');
      }
      const now = iso(this.clock());
      this.run(`UPDATE inbox_items SET status = 'resolved', resolution = 'approved', feedback = ?, resolved_at = ? WHERE id = ?`, feedback, now, item.id);
      this.deps.events.publish({ type: 'inbox.changed', id: item.id, openCount: this.openCount() });
      this.deps.onStageApproved?.({ id: item.id, cardId: item.card_id, purpose: item.purpose, feedback });
      return { queued: false };
    }
    if (item.kind !== 'approval' || !item.approval_id) {
      return this.resumeWith(item, `Approved by you.${feedback ? ` ${feedback}` : ''} Continue.`, 'approved', feedback);
    }
    const approval = this.get(item.approval_id);
    if (approval.status === 'live') {
      this.answerLive(approval.id, true, null, via, remember);
      return { queued: false };
    }
    if (approval.status !== 'waiting') {
      throw new ConflictError(`approval is ${approval.status}`);
    }
    if (remember) {
      this.remember(approval, remember);
    }
    this.run('UPDATE approvals SET decision = ?, decided_via = ?, decided_at = ?, feedback = ? WHERE id = ?',
      'allow', via, iso(this.clock()), feedback, approval.id);

    if (approval.source === 'live_prompt') {
      const grantId = newId(this.clock());
      this.run('INSERT INTO grants (id, approval_id, cloudcli_session_id, tool_name, action_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        grantId, approval.id, approval.cloudcli_session_id, approval.tool_name, approval.action_hash, iso(this.clock() + GRANT_LIFETIME_MS));
      this.run("UPDATE approvals SET status = 'resuming' WHERE id = ?", approval.id);
      try {
        await this.deps.channel.sendMessage(approval.cloudcli_session_id,
          `Approved by you: ${approval.summary}\nContinue where you stopped. This exact action is allowed once.${feedback ? `\nNote: ${feedback}` : ''}`,
          await this.resumeOptions(approval));
      } catch (error) {
        this.run('DELETE FROM grants WHERE id = ?', grantId);
        this.run("UPDATE approvals SET status = 'waiting', decision = NULL, decided_via = NULL, decided_at = NULL WHERE id = ?", approval.id);
        throw new ConflictError(`could not resume the session: ${(error as Error).message}`);
      }
      this.resolveInbox(approval.id, 'approved', feedback);
      this.publish(this.mustGet(approval.id));
      return { queued: false };
    }

    // Codex: run the approved command once, then report its output to the same session.
    this.run("UPDATE approvals SET status = 'resuming' WHERE id = ?", approval.id);
    try {
      this.deps.beforeAction?.({ cardId: approval.card_id, cloudcliSessionId: approval.cloudcli_session_id });
    } catch (error) {
      this.deps.log.warn('preparing the approved action failed', { approvalId: approval.id, error });
    }
    const action = JSON.parse(approval.input_json) as ApprovableAction;
    const result = await (this.deps.runAction ?? runApprovable)(action);
    this.run('UPDATE approvals SET result_json = ? WHERE id = ?', JSON.stringify(result), approval.id);
    this.resolveInbox(approval.id, 'approved', feedback);
    await this.deliverActionResult(this.mustGet(approval.id));
    return { queued: this.mustGet(approval.id).status === 'resuming' };
  }

  /** "Send back with feedback": nothing is approved; the same session gets your feedback. */
  async sendBack(inboxId: string, feedback: string, via: Via): Promise<{ queued: boolean }> {
    const item = this.inboxItem(inboxId);
    if (item.kind === 'question') {
      return this.resumeWith(item, `The user answered: ${feedback}`, 'sent_back', feedback);
    }
    if (item.kind !== 'approval' || !item.approval_id) {
      return this.resumeWith(item, `Not approved yet. Feedback from the user: ${feedback}`, 'sent_back', feedback);
    }
    const approval = this.get(item.approval_id);
    if (approval.status === 'live') {
      this.answerLive(approval.id, false, feedback, via);
      return { queued: false };
    }
    if (approval.status !== 'waiting') {
      throw new ConflictError(`approval is ${approval.status}`);
    }
    try {
      await this.deps.channel.sendMessage(approval.cloudcli_session_id,
        `Not approved: ${approval.summary}\nFeedback from the user: ${feedback}`, await this.resumeOptions(approval));
    } catch (error) {
      throw new ConflictError(`could not reach the session: ${(error as Error).message}`);
    }
    this.finish(approval, 'rejected', { decision: 'deny', decided_via: via, feedback });
    return { queued: false };
  }

  snooze(inboxId: string, until: number): void {
    const item = this.inboxItem(inboxId);
    if (item.status === 'resolved') {
      throw new ConflictError('item is already resolved');
    }
    this.run("UPDATE inbox_items SET status = 'snoozed', snoozed_until = ? WHERE id = ?", iso(until), item.id);
    this.deps.events.publish({ type: 'inbox.changed', id: item.id, openCount: this.openCount() });
  }

  // ── internals ────────────────────────────────────────────────────────────

  private async deliverActionResult(approval: ApprovalRow): Promise<void> {
    const result = JSON.parse(approval.result_json ?? '{}') as ApprovableResult;
    const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n') || '(no output)';
    const outcome = result.error ? `could not start: ${result.error}` : result.timedOut ? 'timed out' : `exit ${result.exitCode ?? result.signal}`;
    try {
      await this.deps.channel.sendMessage(approval.cloudcli_session_id,
        `Approved and run by the hub (once): ${approval.summary}\nResult: ${outcome}\n${output}\nContinue from here.`,
        await this.resumeOptions(approval));
    } catch (error) {
      // Most likely the turn that asked hasn't ended yet; delivered on its `complete` or by the sweep.
      this.deps.log.info('action result waits for the session to be free', { approvalId: approval.id, error });
      return;
    }
    this.finish(approval, 'done', {});
  }

  /**
   * Resolves a review or question and sends your decision to the same session.
   * If the agent is still finishing its turn (CloudCLI answers RUN_IN_PROGRESS),
   * the decision is kept in the item's outbox and delivered when the turn ends
   * (onComplete, or the sweep as a backstop). Returns whether it waits.
   */
  private async resumeWith(item: InboxRow, message: string, resolution: 'approved' | 'sent_back', feedback: string | null): Promise<{ queued: boolean }> {
    if (item.status === 'resolved') {
      throw new ConflictError('item is already resolved');
    }
    if (!item.cloudcli_session_id) {
      throw new ConflictError('this item has no session to continue');
    }
    let queued = false;
    try {
      await this.deps.channel.sendMessage(item.cloudcli_session_id, message, this.sendOptionsFor(item.cloudcli_session_id));
    } catch (error) {
      if ((error as { code?: string }).code !== 'RUN_IN_PROGRESS') {
        throw new ConflictError(`could not reach the session: ${(error as Error).message}`);
      }
      queued = true;
    }
    const now = iso(this.clock());
    this.run(`UPDATE inbox_items SET status = 'resolved', resolution = ?, feedback = ?, resolved_at = ?, outbox_message = ?, outbox_sent_at = ?
        WHERE id = ?`, resolution, feedback, now, message, queued ? null : now, item.id);
    this.deps.events.publish({ type: 'inbox.changed', id: item.id, openCount: this.openCount() });
    return { queued };
  }

  private sendOptionsFor(cloudcliSessionId: string): Record<string, unknown> {
    const threadSession = this.threadSession(cloudcliSessionId);
    return threadSession
      ? hubSendOptions(threadSession.agent, threadSession.permission_mode, allowedToolsOf(threadSession), this.deps.folderFor?.(threadSession.id) ?? null,
        storedRules(this.deps.db, threadSession.thread_id))
      : { enforcePermissionMode: true };
  }

  /** Sends decisions that waited for a turn to end. Only to sessions that aren't running (`idle` lists them). */
  private async deliverOutbox(sessionIds: string[] | null): Promise<void> {
    const pending = this.deps.db.prepare(`SELECT id, cloudcli_session_id, outbox_message FROM inbox_items
        WHERE outbox_message IS NOT NULL AND outbox_sent_at IS NULL ORDER BY resolved_at`).all() as
      Array<{ id: string; cloudcli_session_id: string; outbox_message: string }>;
    for (const item of pending) {
      if (sessionIds && !sessionIds.includes(item.cloudcli_session_id)) {
        continue;
      }
      try {
        await this.deps.channel.sendMessage(item.cloudcli_session_id, item.outbox_message, this.sendOptionsFor(item.cloudcli_session_id));
      } catch (error) {
        this.deps.log.info('decision still waits for the session', { itemId: item.id, error: (error as Error).message });
        continue;
      }
      this.run('UPDATE inbox_items SET outbox_sent_at = ? WHERE id = ?', iso(this.clock()), item.id);
      this.deps.events.publish({ type: 'inbox.changed', id: item.id, openCount: this.openCount() });
    }
  }

  /** The session's own mode, re-asserted (BUILD-PLAN.md section 1: always enforcePermissionMode). */
  private async resumeOptions(approval: ApprovalRow): Promise<Record<string, unknown>> {
    const threadSession = approval.thread_session_id
      ? this.deps.db.prepare('SELECT * FROM thread_sessions WHERE id = ?').get(approval.thread_session_id) as ThreadSessionRow | undefined
      : undefined;
    let permissionMode = threadSession?.permission_mode ?? null;
    if (!permissionMode) {
      try {
        permissionMode = (await this.deps.rest.activeModel(approval.agent, approval.cloudcli_session_id)).permissionMode;
      } catch {
        permissionMode = null;
      }
    }
    return hubSendOptions(approval.agent, permissionMode, allowedToolsOf(threadSession), threadSession ? this.deps.folderFor?.(threadSession.id) ?? null : null,
      threadSession ? storedRules(this.deps.db, threadSession.thread_id) : []);
  }

  private finish(approval: ApprovalRow, status: ApprovalStatus,
    fields: { decision?: 'allow' | 'deny'; decided_via?: string; feedback?: string | null }): ApprovalRow {
    clearTimeout(this.timers.get(approval.id));
    this.timers.delete(approval.id);
    const now = iso(this.clock());
    this.run(`UPDATE approvals SET status = ?, decision = COALESCE(?, decision), decided_via = COALESCE(?, decided_via),
        decided_at = COALESCE(decided_at, CASE WHEN ? IS NOT NULL THEN ? END), feedback = COALESCE(?, feedback), finished_at = ? WHERE id = ?`,
      status, fields.decision ?? null, fields.decided_via ?? null, fields.decided_via ?? null, now, fields.feedback ?? null, now, approval.id);
    // Answered in CloudCLI's own UI: we don't learn whether it was allowed, so don't call it approved.
    const resolution = status === 'rejected' ? 'sent_back'
      : status === 'done' && fields.decided_via !== 'cloudcli' && approval.decision !== 'deny' ? 'approved'
      : 'superseded';
    this.resolveInbox(approval.id, resolution, fields.feedback ?? null);
    const updated = this.mustGet(approval.id);
    this.publish(updated);
    return updated;
  }

  private createInboxItem(approval: ApprovalRow, title: string, subtitle: string): void {
    const threadId = approval.thread_session_id
      ? (this.deps.db.prepare('SELECT thread_id FROM thread_sessions WHERE id = ?').get(approval.thread_session_id) as { thread_id: string } | undefined)?.thread_id ?? null
      : null;
    this.deps.db.prepare(`INSERT INTO inbox_items (id, kind, category, approval_id, card_id, thread_id, cloudcli_session_id, title, subtitle,
        primary_label, status, created_at) VALUES (?, 'approval', 'code', ?, ?, ?, ?, ?, ?, ?, 'open', ?)`)
      .run(newId(this.clock()), approval.id, approval.card_id, threadId, approval.cloudcli_session_id,
        title.length > 200 ? `${title.slice(0, 199)}…` : title, subtitle,
        approval.source === 'agent_request' ? 'Approve and run' : 'Allow once', iso(this.clock()));
    this.deps.events.publish({ type: 'inbox.changed', id: approval.id, openCount: this.openCount() });
  }

  private resolveInbox(approvalId: string, resolution: string, feedback: string | null): void {
    const changed = this.deps.db.prepare(`UPDATE inbox_items SET status = 'resolved', resolution = ?, feedback = COALESCE(?, feedback), resolved_at = ?
        WHERE approval_id = ? AND status <> 'resolved'`).run(resolution, feedback, iso(this.clock()), approvalId);
    if (changed.changes > 0) {
      this.deps.events.publish({ type: 'inbox.changed', id: approvalId, openCount: this.openCount() });
    }
  }

  private moveCardToNeedsYou(cardId: string, reason: string, detail: Record<string, unknown>): void {
    const now = iso(this.clock());
    const changed = this.deps.db.prepare(`UPDATE cards SET "column" = 'needs_you', needs_you_reason = ?, updated_at = ? WHERE id = ? AND "column" <> 'done'`)
      .run(reason, now, cardId);
    if (changed.changes > 0) {
      this.run("INSERT INTO card_events (card_id, at, actor, kind, detail_json) VALUES (?, ?, 'helper', 'moved', ?)",
        cardId, now, JSON.stringify({ to: 'needs_you', reason, ...detail }));
      this.deps.events.publish({ type: 'card.changed', id: cardId });
    }
  }

  private async titleFor(sessionId: string, cardId: string | null): Promise<string> {
    if (cardId) {
      const card = this.deps.db.prepare('SELECT key, title FROM cards WHERE id = ?').get(cardId) as { key: string; title: string } | undefined;
      if (card) {
        return `${card.key} ${card.title}`;
      }
    }
    const cached = this.titles.get(sessionId);
    if (cached) {
      return cached;
    }
    try {
      const details = await this.deps.rest.session(sessionId);
      const title = details.summary || details.project?.displayName || 'a chat';
      this.titles.set(sessionId, title);
      return title;
    } catch {
      return 'a chat';
    }
  }

  private threadSession(cloudcliSessionId: string): ThreadSessionRow | undefined {
    return this.deps.db.prepare('SELECT * FROM thread_sessions WHERE cloudcli_session_id = ?').get(cloudcliSessionId) as ThreadSessionRow | undefined;
  }

  private cardFor(threadId: string): string | null {
    return (this.deps.db.prepare('SELECT card_id FROM threads WHERE id = ?').get(threadId) as { card_id: string | null } | undefined)?.card_id ?? null;
  }

  private inboxItem(id: string): InboxRow {
    const item = this.deps.db.prepare('SELECT * FROM inbox_items WHERE id = ?').get(id) as InboxRow | undefined;
    if (!item) {
      throw new NotFoundError('inbox item not found');
    }
    return item;
  }

  private inboxIdFor(approvalId: string): string {
    return (this.deps.db.prepare('SELECT id FROM inbox_items WHERE approval_id = ?').get(approvalId) as { id: string } | undefined)?.id ?? '';
  }

  openCount(): number {
    return (this.deps.db.prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE status = 'open'").get() as { n: number }).n;
  }

  get(id: string): ApprovalRow {
    const approval = this.one('SELECT * FROM approvals WHERE id = ?', id);
    if (!approval) {
      throw new NotFoundError('approval not found');
    }
    return approval;
  }

  private mustGet(id: string): ApprovalRow {
    return this.get(id);
  }

  private one(sql: string, ...params: unknown[]): ApprovalRow | undefined {
    return this.deps.db.prepare(sql).get(...params) as ApprovalRow | undefined;
  }

  private all(sql: string, ...params: unknown[]): ApprovalRow[] {
    return this.deps.db.prepare(sql).all(...params) as ApprovalRow[];
  }

  private run(sql: string, ...params: unknown[]): void {
    this.deps.db.prepare(sql).run(...params);
  }

  private publish(approval: ApprovalRow): void {
    this.deps.events.publish({ type: 'approval.changed', id: approval.id, status: approval.status });
  }

  private async guard(label: string, work: () => unknown): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.deps.log.error(`approval ${label} failed`, { error });
    }
  }
}
