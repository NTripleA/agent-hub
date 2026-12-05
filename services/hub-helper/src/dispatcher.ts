/**
 * The dispatcher (BUILD-PLAN.md section 6): starts workers on Ready cards and
 * decides what happens when their turn ends.
 *
 * - Every 5 s and on board changes: for each Ready card whose dependencies
 *   are done, while the board has a free worker slot, claim
 *   `dispatches(card, stage, attempt)` in one transaction (unique, so a restart
 *   can't start the same attempt twice), move the card to Picked up, then
 *   start (or resume) the stage's role session with a worker brief.
 * - When the turn ends: `report_result` decides. done → next stage, the spec
 *   review, or Done; blocked → a question in the Inbox; needs_review → a
 *   review. No report → one nudge, then Needs you. An error → up to 2
 *   automatic retries, then Needs you. A plan limit → pause, or the other
 *   agent, as the board says. Nothing gated is ever retried by itself.
 * - A card that went to Needs you for an approval, review or question goes
 *   back to Picked up when its session starts working again.
 */
import { ConflictError } from './approvals/service.js';
import { ROLE_LABEL, defaultRoles, pipelineOf, sessionModeFor, type BoardService, type CardRow } from './boards.js';
import type { CloudCliRest } from './cloudcli/rest.js';
import type { CloudCliEvent, SessionChannel } from './cloudcli/socket.js';
import type { Agent, NeedsYouReason, RoleConfig, StageRole } from './contract.js';
import { iso, newId, type Clock, type Db } from './db.js';
import type { HubEvents } from './events.js';
import { commitAll, isRepo, switchTo } from './git.js';
import type { LiveSessions } from './live.js';
import type { Logger } from './log.js';
import type { Notifier } from './telegram.js';
import type { ThreadService, ThreadSessionRow } from './threads.js';

const AGENT_LABEL: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex' };
const TICK_MS = 5000;
/** Automatic attempts per stage after errors: the first plus 2 retries (section 6). */
const MAX_ATTEMPTS = 3;
const PLAN_LIMIT = /usage limit|rate.?limit|plan limit|quota|too many requests|\b429\b|limit (?:reached|exceeded)|out of credits|try again (?:at|in|later)/i;

type DispatchRow = {
  id: string; card_id: string; stage_index: number; attempt: number; status: 'claimed' | 'started' | 'finished' | 'failed' | 'abandoned';
  thread_session_id: string | null; error: string | null; claimed_at: string; started_at: string | null; finished_at: string | null;
  last_report_event_id: number | null; nudges: number;
};

type Report = { id: number; status: 'done' | 'blocked' | 'needs_review'; summary: string };

export type DispatcherDeps = {
  db: Db;
  boards: BoardService;
  threads: ThreadService;
  channel: SessionChannel;
  live: LiveSessions;
  rest: Pick<CloudCliRest, 'running'>;
  events: HubEvents;
  notifier: Notifier;
  log: Logger;
  clock?: Clock;
};

const ROLE_BRIEF: Record<StageRole, (card: CardRow, branch: string) => string> = {
  spec: (card) => `Write a spec for this card in docs/specs/${card.key}.md: the goal, the approach, the files to touch, and how to test it. `
    + 'Don\'t change any other file.',
  build: (card, branch) => [
    `Implement the card. Work on the git branch ${branch} (create it from the current branch if it doesn't exist) and commit your work there.`,
    `If docs/specs/${card.key}.md exists, follow it.`,
    'Run the tests that cover what you changed.',
    `If the repository has a remote, push the branch when you're done (git push -u origin ${branch}); pushing always waits for the user's approval.`,
  ].join(' '),
  review: (card, branch) => `Review the work for this card (branch ${branch}) against the card and docs/specs/${card.key}.md if it exists. `
    + 'Fix only small, obvious problems and commit them; report anything bigger. Don\'t push.',
  research: (card) => `Research the question on this card and write your findings to docs/research/${card.key}.md. Don't change code.`,
};

/** Codex's version of the git steps: the hub owns git, because Codex's sandbox can't write .git. */
const CODEX_GIT: Record<'build' | 'review', (card: CardRow, branch: string) => string> = {
  build: (card, branch) => [
    `Implement the card. The hub has put this folder on the git branch ${branch}.`,
    `If docs/specs/${card.key}.md exists, follow it. Run the tests that cover what you changed.`,
    'Your sandbox can\'t write to .git, so don\'t create branches or commit: when you report done, the hub commits your changes to the branch.',
    `If the repository has a remote, publish the branch when you're done: call request_approval with the command "git push -u origin ${branch}" and end your turn. `
      + 'The hub commits your changes, then pushes once the user approves, and sends you the result. Then call report_result.',
  ].join(' '),
  review: (card, branch) => `Review the work for this card (branch ${branch}, which the folder is on) against the card and docs/specs/${card.key}.md if it exists. `
    + 'Fix only small, obvious problems; the hub commits your changes when you report done (your sandbox can\'t write .git). Report anything bigger. Don\'t push.',
};

export class Dispatcher {
  private readonly clock: Clock;
  private timer: NodeJS.Timeout | null = null;
  private kickTimer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly deps: DispatcherDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  private now(): string {
    return iso(this.clock());
  }

  start(): void {
    const onEvent = (event: CloudCliEvent) => {
      if (event.kind === 'complete' && event.sessionId) {
        void this.guard(() => this.onTurnEnd(event.sessionId!, event));
      }
    };
    this.deps.channel.on('event', onEvent);
    const offLive = this.deps.live.onSessionEvent((sessionId, event) => {
      if (['text', 'tool_use', 'thinking', 'permission_request'].includes(event.kind)) {
        this.onWorking(sessionId, event.timestamp);
      }
    });
    const offChanges = this.deps.events.onChange((change) => {
      if (change.type === 'card.changed' || change.type === 'board.changed') {
        this.kick();
      }
    });
    this.offs.push(() => this.deps.channel.off('event', onEvent), offLive, offChanges);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.guard(async () => {
      await this.recover();
      await this.tick();
    });
  }

  stop(): void {
    for (const off of this.offs.splice(0)) {
      off();
    }
    if (this.timer) {
      clearInterval(this.timer);
    }
    if (this.kickTimer) {
      clearTimeout(this.kickTimer);
    }
  }

  /** A board changed: look again soon (debounced, so a burst of changes is one pass). */
  kick(): void {
    if (this.kickTimer) {
      return;
    }
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.tick();
    }, 200);
    this.kickTimer.unref();
  }

  private async guard(work: () => Promise<void> | void): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.deps.log.error('dispatcher failed', { error });
    }
  }

  // ── Starting work ────────────────────────────────────────────────────────

  /** One pass over every board. Passes never overlap. */
  async tick(): Promise<void> {
    if (this.ticking) {
      return this.ticking;
    }
    this.ticking = this.guard(() => this.dispatchReady()).finally(() => {
      this.ticking = null;
    });
    return this.ticking;
  }

  private async dispatchReady(): Promise<void> {
    const { db } = this.deps;
    const boards = db.prepare('SELECT id, max_workers FROM boards WHERE archived_at IS NULL').all() as Array<{ id: string; max_workers: number }>;
    for (const board of boards) {
      const busy = (db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE board_id = ? AND "column" = 'picked_up'`).get(board.id) as { n: number }).n;
      let free = board.max_workers - busy;
      if (free <= 0) {
        continue;
      }
      const ready = db.prepare(`SELECT * FROM cards c WHERE c.board_id = ? AND c."column" = 'ready'
          AND NOT EXISTS (SELECT 1 FROM card_deps d JOIN cards dep ON dep.id = d.depends_on WHERE d.card_id = c.id AND dep."column" <> 'done')
          ORDER BY c.position`).all(board.id) as CardRow[];
      for (const card of ready) {
        if (free <= 0) {
          break;
        }
        const dispatch = this.claim(card);
        if (dispatch) {
          free -= 1;
          await this.begin(dispatch, card);
        }
      }
    }
  }

  /** Claims the next attempt of the card's stage and moves it to Picked up, atomically. Null if someone else got it. */
  private claim(card: CardRow): DispatchRow | null {
    const { db } = this.deps;
    try {
      return db.transaction(() => {
        const moved = db.prepare(`UPDATE cards SET "column" = 'picked_up', stage_started_at = ?, needs_you_reason = NULL, needs_you_detail = NULL,
            position = ?, updated_at = ? WHERE id = ? AND "column" = 'ready'`).run(this.now(), this.clock(), this.now(), card.id);
        if (moved.changes !== 1) {
          return null;
        }
        const attempt = ((db.prepare('SELECT MAX(attempt) AS n FROM dispatches WHERE card_id = ? AND stage_index = ?').get(card.id, card.stage_index) as { n: number | null }).n ?? 0) + 1;
        const id = newId(this.clock());
        db.prepare(`INSERT INTO dispatches (id, card_id, stage_index, attempt, status, claimed_at) VALUES (?, ?, ?, ?, 'claimed', ?)`)
          .run(id, card.id, card.stage_index, attempt, this.now());
        this.deps.boards.event(card.id, 'helper', 'moved', { from: 'ready', to: 'picked_up' });
        return db.prepare('SELECT * FROM dispatches WHERE id = ?').get(id) as DispatchRow;
      })();
    } catch (error) {
      // The unique (card, stage, attempt) key: another pass claimed it first.
      this.deps.log.warn('dispatch claim refused', { cardId: card.id, error });
      return null;
    }
  }

  private stageOf(card: CardRow): StageRole {
    const stage = pipelineOf(card)[card.stage_index];
    if (!stage) {
      throw new ConflictError(`${card.key} has no stage ${card.stage_index + 1}`);
    }
    return stage;
  }

  /** Starts or resumes the session for a claimed attempt. Failing to start puts the card in Needs you. */
  private async begin(dispatch: DispatchRow, card: CardRow, options: { agent?: Agent; note?: string } = {}): Promise<void> {
    const { boards, threads, db } = this.deps;
    const board = boards.boardOf(card.id);
    try {
      const stage = this.stageOf(card);
      const configured = boards.role(board.id, stage);
      const role: RoleConfig = options.agent ? this.substitute(configured, options.agent) : configured;
      const mode = sessionModeFor(role);
      const branch = card.branch ?? `${card.key.toLowerCase()}`;
      if (!card.branch && (stage === 'build' || stage === 'review')) {
        db.prepare('UPDATE cards SET branch = ? WHERE id = ?').run(branch, card.id);
      }
      // Codex can't write .git, so the hub puts the folder on the card's branch for it.
      if (role.agent === 'codex' && (stage === 'build' || stage === 'review') && isRepo(board.folder)) {
        switchTo(board.folder, branch);
        boards.event(card.id, 'helper', 'git', { action: 'switched', branch });
      }
      const brief = this.brief(card, stage, role, branch, dispatch.attempt, options.note ?? null, role.agent === 'codex' && isRepo(board.folder));
      const sessions = card.thread_id ? threads.sessionsOf(card.thread_id) : [];
      const existing = options.agent ? undefined : sessions.filter((session) => session.role === stage && session.agent === role.agent).at(-1);

      let row: ThreadSessionRow;
      if (existing) {
        // The same role on the same agent already worked on this card: continue in that session, with its context.
        threads.setSelection(existing.id, { model: role.model, effort: role.effort, permissionMode: mode.permissionMode });
        db.prepare('UPDATE thread_sessions SET allowed_tools_json = ? WHERE id = ?').run(JSON.stringify(mode.allowedTools), existing.id);
        row = threads.sessionById(existing.id)!;
        threads.setActiveSession(row.thread_id, row.id);
        // A later attempt continues where it stopped; a new stage for the same role gets the full brief.
        await threads.send(row, dispatch.attempt > 1
          ? this.continueMessage(card, stage, options.note ?? 'The user moved the card back to Ready.')
          : brief);
      } else if (card.thread_id) {
        row = await threads.addSession(card.thread_id, {
          agent: role.agent, model: role.model, effort: role.effort, permissionMode: mode.permissionMode, role: stage, allowedTools: mode.allowedTools,
        });
        threads.setActiveSession(card.thread_id, row.id);
        await threads.send(row, brief);
      } else {
        const started = await threads.start({
          folder: board.folder, agent: role.agent, kind: 'worker', cardId: card.id, title: `${card.key} ${card.title}`,
          ...(role.model ? { model: role.model } : {}), ...(role.effort ? { effort: role.effort } : {}),
          permissionMode: mode.permissionMode, role: stage, allowedTools: mode.allowedTools,
          message: `{{HUB_PREAMBLE}}\n\n${brief}`, rawMessage: true,
        });
        db.prepare('UPDATE cards SET thread_id = ? WHERE id = ?').run(started.threadId, card.id);
        row = threads.sessionById(started.threadSessionId)!;
      }
      db.prepare("UPDATE dispatches SET status = 'started', thread_session_id = ?, started_at = ? WHERE id = ?").run(row.id, this.now(), dispatch.id);
      boards.event(card.id, 'helper', 'dispatched', { stage, role: ROLE_LABEL[stage], agent: role.agent, model: role.model, attempt: dispatch.attempt });
      this.deps.log.info('worker started', { card: card.key, stage, agent: role.agent, attempt: dispatch.attempt });
    } catch (error) {
      const message = (error as Error).message;
      db.prepare("UPDATE dispatches SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(message, this.now(), dispatch.id);
      this.toNeedsYou(card.id, 'error', `Couldn't start the worker: ${message}`);
    }
    boards.publishCard(card.id, board.id);
  }

  /** The other agent for a role, for "Switch to the other agent" on a plan limit. */
  private substitute(role: RoleConfig, agent: Agent): RoleConfig {
    if (agent === role.agent) {
      return role;
    }
    const fallback = defaultRoles().find((entry) => entry.role === role.role && entry.agent === agent);
    return agent === 'codex'
      ? { role: role.role, agent, model: null, effort: null, permissionMode: 'acceptEdits', allowedTools: [] }
      : { role: role.role, agent, model: null, effort: null, permissionMode: 'board_rules', allowedTools: fallback?.allowedTools ?? defaultRoles()[1]!.allowedTools };
  }

  /** What a worker reads first (section 6): its stage, the card, the board's instructions, decisions and context, and how to report. */
  brief(card: CardRow, stage: StageRole, role: RoleConfig, branch: string, attempt: number, note: string | null, hubGit = false): string {
    const board = this.deps.boards.detail(card.board_id);
    const pipeline = pipelineOf(card);
    const previous = card.stage_index > 0 && card.last_summary
      ? `The previous stage (${ROLE_LABEL[pipeline[card.stage_index - 1]!]}) reported:\n${card.last_summary}` : '';
    return [
      `You're the ${ROLE_LABEL[stage]} for card ${card.key} on the board "${board.name}": ${card.title}`,
      `Stage ${card.stage_index + 1} of ${pipeline.length} (${pipeline.map((entry, index) => (index === card.stage_index ? `[${entry}]` : entry)).join(' → ')}).`
        + (attempt > 1 ? ` This is attempt ${attempt}.` : ''),
      hubGit && (stage === 'build' || stage === 'review') ? CODEX_GIT[stage](card, branch) : ROLE_BRIEF[stage](card, branch),
      board.instructions.trim() ? `The user's instructions for this board:\n${board.instructions.trim()}` : '',
      board.decisions.length > 0 ? `Decisions the user made on this board (follow them):\n${board.decisions.map((decision) => `- ${decision.text}`).join('\n')}` : '',
      board.contextPaths.length > 0 ? `Read these first: ${board.contextPaths.join(', ')}` : '',
      `The card:\n${card.body_md.trim() || '(no description beyond the title)'}`,
      previous,
      note ?? '',
      'When the stage is finished, call the agent-hub tool report_result with your hub_ref: status "done" and a short summary of what you did and '
        + 'where (files, branch); "blocked" and what you need; or "needs_review" if the user should look before the card moves on. Then end your turn. '
        + 'If you need a decision partway through, use ask_user and end your turn.',
    ].filter(Boolean).join('\n\n');
  }

  private continueMessage(card: CardRow, stage: StageRole, why: string): string {
    return `${why} Continue the ${ROLE_LABEL[stage]} stage of ${card.key} from where you are. When it's finished, call report_result, then end your turn.`;
  }

  // ── When a turn ends ─────────────────────────────────────────────────────

  private dispatchFor(cloudcliSessionId: string): (DispatchRow & { session: ThreadSessionRow }) | null {
    const session = this.deps.threads.sessionRow(cloudcliSessionId);
    if (!session) {
      return null;
    }
    const dispatch = this.deps.db.prepare("SELECT * FROM dispatches WHERE thread_session_id = ? AND status = 'started' ORDER BY claimed_at DESC, rowid DESC LIMIT 1")
      .get(session.id) as DispatchRow | undefined;
    return dispatch ? { ...dispatch, session } : null;
  }

  async onTurnEnd(cloudcliSessionId: string, complete: CloudCliEvent | null): Promise<void> {
    const dispatch = this.dispatchFor(cloudcliSessionId);
    if (!dispatch) {
      return;
    }
    const { boards, db } = this.deps;
    const card = boards.card(dispatch.card_id);
    // In Needs you (an approval, review or question during the turn) or moved by you: nothing to decide now.
    if (card.column !== 'picked_up') {
      return;
    }
    const stage = this.stageOf(card);

    if (complete?.aborted === true) {
      db.prepare("UPDATE dispatches SET status = 'failed', error = 'stopped', finished_at = ? WHERE id = ?").run(this.now(), dispatch.id);
      this.toNeedsYou(card.id, 'error', 'The worker was stopped before it finished. Move the card to Ready to continue.');
      return;
    }

    const failure = this.failureOf(cloudcliSessionId, complete);
    if (failure) {
      db.prepare("UPDATE dispatches SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(failure, this.now(), dispatch.id);
      if (PLAN_LIMIT.test(failure)) {
        await this.onPlanLimit(card, dispatch, failure);
        return;
      }
      if (dispatch.attempt < MAX_ATTEMPTS) {
        boards.event(card.id, 'helper', 'retried', { error: failure, attempt: dispatch.attempt + 1 });
        await this.retry(card, `Your last turn ended with an error: ${failure}`);
        return;
      }
      this.toNeedsYou(card.id, 'error', `The worker failed ${MAX_ATTEMPTS} times. Last error: ${failure}`);
      return;
    }

    const report = this.newReport(card.id, dispatch);
    if (!report) {
      if (dispatch.nudges === 0) {
        db.prepare('UPDATE dispatches SET nudges = nudges + 1 WHERE id = ?').run(dispatch.id);
        boards.event(card.id, 'helper', 'nudged', {});
        await this.deps.threads.send(dispatch.session, 'You ended your turn without calling report_result. If the stage is finished, call it now with '
          + 'status "done" and a short summary; if not, carry on, or call it with "blocked" and say what you need. Then end your turn.');
        return;
      }
      db.prepare("UPDATE dispatches SET status = 'failed', error = 'no report', finished_at = ? WHERE id = ?").run(this.now(), dispatch.id);
      this.toNeedsYou(card.id, 'error', 'The turn ended without a report. Check the session, then move the card to Ready to continue or to Done.');
      return;
    }
    db.prepare('UPDATE dispatches SET last_report_event_id = ? WHERE id = ?').run(report.id, dispatch.id);
    db.prepare('UPDATE cards SET last_summary = ? WHERE id = ?').run(report.summary, card.id);

    if (report.status === 'blocked') {
      this.fileItem(card, dispatch.session, { kind: 'question', title: `${card.key} is blocked: ${card.title}`, body: report.summary, purpose: null });
      this.toNeedsYou(card.id, 'question', report.summary);
      return;
    }
    const pipeline = pipelineOf(card);
    const specGate = stage === 'spec' && pipeline[card.stage_index + 1] !== undefined;
    if (report.status === 'needs_review' || specGate) {
      this.fileItem(card, dispatch.session, {
        kind: 'review',
        title: specGate ? `${card.key} spec ready: ${card.title}` : `${card.key} ready for review: ${card.title}`,
        body: report.summary,
        purpose: specGate ? 'spec_review' : 'stage_review',
        primaryLabel: specGate ? 'Approve the spec' : 'Approve this stage',
      });
      this.toNeedsYou(card.id, 'review', specGate ? 'The spec is ready for your review.' : 'The worker asked you to review this stage.');
      return;
    }
    this.commitCodexWork(card, dispatch.session, report.summary);
    this.finishStage(card, dispatch.id);
  }

  /**
   * Commits a Codex worker's changes on the card's branch (Codex can't write .git). Called when it reports done and right
   * before an approved push. Local only; a failure is recorded on the card, not fatal.
   */
  commitCodexWork(card: CardRow, session: ThreadSessionRow, summary: string | null): string | null {
    const fresh = this.deps.boards.card(card.id);
    if (session.agent !== 'codex' || !fresh.branch) {
      return null;
    }
    const folder = this.deps.boards.boardOf(card.id).folder;
    if (!isRepo(folder)) {
      return null;
    }
    try {
      const hash = commitAll(folder, fresh.branch, `${fresh.key}: ${fresh.title}${summary ? `\n\n${summary}` : ''}\n\nCommitted by Agent Hub for a Codex worker.`);
      if (hash) {
        this.deps.boards.event(card.id, 'helper', 'git', { action: 'committed', branch: fresh.branch, commit: hash });
      }
      return hash;
    } catch (error) {
      this.deps.boards.event(card.id, 'helper', 'git', { action: 'commit_failed', error: (error as Error).message });
      return null;
    }
  }

  /** Before the hub runs an approved Codex push for a card: commit what the worker changed, so the push carries it. */
  beforeApprovedAction(cardId: string | null, cloudcliSessionId: string): void {
    if (!cardId) {
      return;
    }
    const session = this.deps.threads.sessionRow(cloudcliSessionId);
    if (session) {
      this.commitCodexWork(this.deps.boards.card(cardId), session, this.deps.boards.card(cardId).last_summary);
    }
  }

  /** The stage is done: the next stage goes to Ready, or the card is Done. */
  private finishStage(card: CardRow, dispatchId: string, afterSpecReview = false): void {
    const { db, boards } = this.deps;
    db.prepare("UPDATE dispatches SET status = 'finished', finished_at = ? WHERE id = ?").run(this.now(), dispatchId);
    const pipeline = pipelineOf(card);
    const next = card.stage_index + 1;
    const now = this.now();
    if (next >= pipeline.length) {
      db.prepare(`UPDATE cards SET "column" = 'done', done_at = ?, needs_you_reason = NULL, needs_you_detail = NULL, updated_at = ? WHERE id = ?`).run(now, now, card.id);
      boards.event(card.id, 'helper', 'moved', { from: card.column, to: 'done' });
    } else {
      // After a spec review, "Start building as soon as I approve a spec" decides between Ready (builds now) and Draft (later).
      const board = boards.boardOf(card.id);
      const to = afterSpecReview && !board.auto_build_after_spec ? 'draft' : 'ready';
      db.prepare(`UPDATE cards SET "column" = ?, stage_index = ?, needs_you_reason = NULL, needs_you_detail = NULL, updated_at = ? WHERE id = ?`)
        .run(to, next, now, card.id);
      boards.event(card.id, 'helper', 'moved', { from: card.column, to, stage: pipeline[next] });
    }
    boards.publishCard(card.id, card.board_id);
    this.kick();
  }

  /** A dispatcher-filed review was approved in the Inbox (ApprovalService.onStageApproved). */
  onStageApproved(cardId: string, purpose: 'spec_review' | 'stage_review'): void {
    const card = this.deps.boards.card(cardId);
    const dispatch = this.deps.db.prepare("SELECT id FROM dispatches WHERE card_id = ? AND stage_index = ? AND status = 'started' ORDER BY attempt DESC LIMIT 1")
      .get(cardId, card.stage_index) as { id: string } | undefined;
    this.deps.boards.event(cardId, 'user', 'approved', { purpose });
    if (!dispatch) {
      this.deps.log.warn('approved a stage with no running dispatch', { cardId });
      return;
    }
    this.finishStage(card, dispatch.id, purpose === 'spec_review');
  }

  private newReport(cardId: string, dispatch: DispatchRow): Report | null {
    const row = this.deps.db.prepare(`SELECT id, detail_json FROM card_events WHERE card_id = ? AND kind = 'reported' AND at >= ? AND id > ?
        ORDER BY id DESC LIMIT 1`).get(cardId, dispatch.started_at ?? dispatch.claimed_at, dispatch.last_report_event_id ?? 0) as
      { id: number; detail_json: string } | undefined;
    if (!row) {
      return null;
    }
    const detail = JSON.parse(row.detail_json) as { status: Report['status']; summary: string };
    return { id: row.id, status: detail.status, summary: detail.summary };
  }

  /** The run's error, if it failed: an `error` event in it, or a `complete` that says it didn't succeed. */
  private failureOf(cloudcliSessionId: string, complete: CloudCliEvent | null): string | null {
    const errors = this.deps.live.replay(cloudcliSessionId).filter((event) => event.kind === 'error');
    const last = errors.at(-1);
    if (last) {
      return typeof last.error === 'string' ? last.error : last.content ?? 'error';
    }
    if (complete && complete.success === false) {
      return typeof complete.error === 'string' ? complete.error : `the run failed (exit ${String(complete.exitCode ?? '?')})`;
    }
    return null;
  }

  /** A new attempt of the same stage, in the same session, told why. */
  private async retry(card: CardRow, why: string): Promise<void> {
    this.deps.db.prepare(`UPDATE cards SET "column" = 'ready', updated_at = ? WHERE id = ?`).run(this.now(), card.id);
    const dispatch = this.claim(this.deps.boards.card(card.id));
    if (dispatch) {
      await this.begin(dispatch, this.deps.boards.card(card.id), { note: why });
    }
  }

  private async onPlanLimit(card: CardRow, dispatch: DispatchRow & { session: ThreadSessionRow }, failure: string): Promise<void> {
    const board = this.deps.boards.boardOf(card.id);
    if (board.on_plan_limit === 'other_agent') {
      const other: Agent = dispatch.session.agent === 'claude' ? 'codex' : 'claude';
      this.deps.boards.event(card.id, 'helper', 'switched_agent', { from: dispatch.session.agent, to: other, reason: failure });
      this.deps.db.prepare(`UPDATE cards SET "column" = 'ready', updated_at = ? WHERE id = ?`).run(this.now(), card.id);
      const next = this.claim(this.deps.boards.card(card.id));
      if (next) {
        await this.begin(next, this.deps.boards.card(card.id), {
          agent: other,
          note: `${AGENT_LABEL[dispatch.session.agent]} was on this stage and hit its plan limit. Check the folder's current state (git status, `
            + 'the files it touched) and carry on from there.',
        });
      }
      return;
    }
    this.toNeedsYou(card.id, 'plan_limit', `${AGENT_LABEL[dispatch.session.agent]} hit its plan limit: ${failure}`);
  }

  // ── Back to work ─────────────────────────────────────────────────────────

  /** A session tied to a running attempt started working again (approved, answered, sent back): its card is Picked up again. */
  private onWorking(cloudcliSessionId: string, at: string): void {
    const dispatch = this.dispatchFor(cloudcliSessionId);
    if (!dispatch) {
      return;
    }
    const card = this.deps.boards.card(dispatch.card_id);
    if (card.column !== 'needs_you') {
      return;
    }
    // Not the turn that asked (a reconnect replays it), and not while its Inbox item is still open: only new work counts.
    if (at <= card.updated_at || this.deps.db.prepare("SELECT 1 FROM inbox_items WHERE card_id = ? AND status IN ('open', 'snoozed')").get(card.id)) {
      return;
    }
    const now = this.now();
    this.deps.db.prepare(`UPDATE cards SET "column" = 'picked_up', needs_you_reason = NULL, needs_you_detail = NULL, updated_at = ? WHERE id = ?`).run(now, card.id);
    this.deps.boards.event(card.id, 'helper', 'moved', { from: 'needs_you', to: 'picked_up', why: 'working again' });
    this.deps.boards.publishCard(card.id, card.board_id);
  }

  // ── Restarts ─────────────────────────────────────────────────────────────

  /**
   * After a restart (section 6, "nothing spawns twice"):
   * - an attempt claimed but never started may or may not have created a session: it's not restarted by itself;
   * - an attempt started whose run ended while hub-helper was down is judged now, as if its `complete` had arrived.
   */
  async recover(): Promise<void> {
    const { db } = this.deps;
    const claimed = db.prepare("SELECT * FROM dispatches WHERE status = 'claimed'").all() as DispatchRow[];
    for (const dispatch of claimed) {
      db.prepare("UPDATE dispatches SET status = 'abandoned', error = ?, finished_at = ? WHERE id = ?")
        .run('hub-helper stopped while starting this worker', this.now(), dispatch.id);
      const card = this.deps.boards.card(dispatch.card_id);
      if (card.column === 'picked_up') {
        this.toNeedsYou(card.id, 'error', 'hub-helper stopped while starting this card\'s worker. Check its session, then move it to Ready to try again.');
      }
    }
    const started = db.prepare(`SELECT d.*, s.cloudcli_session_id AS sid FROM dispatches d JOIN thread_sessions s ON s.id = d.thread_session_id
        JOIN cards c ON c.id = d.card_id WHERE d.status = 'started' AND c."column" = 'picked_up'`).all() as Array<DispatchRow & { sid: string }>;
    if (started.length === 0) {
      return;
    }
    let running: Set<string>;
    try {
      running = new Set((await this.deps.rest.running()).map((session) => session.sessionId));
    } catch (error) {
      this.deps.log.warn('could not check running sessions after a restart', { error });
      return;
    }
    for (const dispatch of started) {
      if (!running.has(dispatch.sid)) {
        await this.onTurnEnd(dispatch.sid, null);
      }
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private toNeedsYou(cardId: string, reason: NeedsYouReason, detail: string): void {
    const { db, boards } = this.deps;
    const card = boards.card(cardId);
    db.prepare(`UPDATE cards SET "column" = 'needs_you', needs_you_reason = ?, needs_you_detail = ?, updated_at = ? WHERE id = ?`)
      .run(reason, detail, this.now(), cardId);
    boards.event(cardId, 'helper', 'moved', { from: card.column, to: 'needs_you', reason, detail });
    boards.publishCard(cardId, card.board_id);
    if (reason === 'error' || reason === 'plan_limit') {
      void this.deps.notifier.notify({
        dedupeKey: `card:${cardId}:${reason}:${this.clock()}`, targetKind: 'card', targetId: cardId,
        title: `${card.key} ${card.title}`, need: reason === 'plan_limit' ? 'paused: plan limit' : 'needs you: the worker stopped', linkPath: '/board/',
      });
    }
  }

  private fileItem(card: CardRow, session: ThreadSessionRow, item: {
    kind: 'review' | 'question'; title: string; body: string; purpose: 'spec_review' | 'stage_review' | null; primaryLabel?: string;
  }): void {
    const id = newId(this.clock());
    this.deps.db.prepare(`INSERT INTO inbox_items (id, kind, category, card_id, thread_id, cloudcli_session_id, title, subtitle, body_md, steps_json,
        primary_label, purpose, status, created_at) VALUES (?, ?, 'code', ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'open', ?)`)
      .run(id, item.kind, card.id, session.thread_id, session.cloudcli_session_id, item.title, card.key, item.body, item.primaryLabel ?? null,
        item.purpose, this.now());
    const openCount = (this.deps.db.prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE status = 'open'").get() as { n: number }).n;
    this.deps.events.publish({ type: 'inbox.changed', id, openCount });
    void this.deps.notifier.notify({
      dedupeKey: `inbox:${id}`, targetKind: 'inbox_item', targetId: id, title: item.title,
      need: item.kind === 'question' ? 'needs your answer' : 'ready for your review', linkPath: `/inbox/${id}`,
    });
  }
}

