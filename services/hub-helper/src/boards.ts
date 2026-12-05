/**
 * Boards and cards (BUILD-PLAN.md section 6; section 7, M4): the data and the
 * rules for changing it. Starting work on cards is the dispatcher's job
 * (dispatcher.ts); this file never starts a session.
 */
import fs from 'node:fs';
import path from 'node:path';

import { ConflictError, NotFoundError } from './approvals/service.js';
import type { SessionChannel } from './cloudcli/socket.js';
import type {
  Agent, BoardDecision, BoardDetail, BoardRole, BoardSummary, CardColumn, CardEvent, CardView, NeedsYouReason, RoleConfig, StageRole,
} from './contract.js';
import { iso, newId, type Clock, type Db } from './db.js';
import type { HubEvents } from './events.js';
import { ALLOWABLE_TOOLS } from './session-options.js';
import { realFolder } from './threads.js';

export const STAGE_ROLES: StageRole[] = ['spec', 'build', 'review', 'research'];
export const ROLES: BoardRole[] = ['orchestrator', ...STAGE_ROLES];
export const ROLE_LABEL: Record<BoardRole, string> = {
  orchestrator: 'Orchestrator', spec: 'Spec writer', build: 'Builder', review: 'Reviewer', research: 'Researcher',
};

/** Claude's "Board rules": ask before anything, except reading and editing files in the board folder. */
export const BOARD_RULES = 'board_rules';
const DEFAULT_ALLOWLIST = ['Read', 'Glob', 'Grep', 'LS', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'TodoWrite'];

/** New boards start like the design: Claude Code plans, writes specs and reviews; Codex builds. */
export function defaultRoles(): RoleConfig[] {
  const claude = (role: BoardRole): RoleConfig => ({ role, agent: 'claude', model: null, effort: null, permissionMode: BOARD_RULES, allowedTools: [...DEFAULT_ALLOWLIST] });
  return [
    claude('orchestrator'),
    claude('spec'),
    { role: 'build', agent: 'codex', model: null, effort: null, permissionMode: 'acceptEdits', allowedTools: [] },
    claude('review'),
    claude('research'),
  ];
}

/** The modes a role may use (section 1): Claude's gated modes plus "Board rules"; Codex's `acceptEdits`. */
export function roleModes(agent: Agent): string[] {
  return agent === 'claude' ? [BOARD_RULES, 'default', 'acceptEdits', 'plan'] : ['acceptEdits'];
}

/** What a role's session is actually sent: "Board rules" is Claude `default` plus the allowlist. */
export function sessionModeFor(role: RoleConfig): { permissionMode: string; allowedTools: string[] } {
  if (role.agent === 'claude' && role.permissionMode === BOARD_RULES) {
    return { permissionMode: 'default', allowedTools: role.allowedTools.filter((tool) => (ALLOWABLE_TOOLS as readonly string[]).includes(tool)) };
  }
  return { permissionMode: role.permissionMode, allowedTools: [] };
}

type BoardRow = {
  id: string; name: string; folder: string; card_prefix: string; next_card_number: number; instructions: string; context_paths_json: string;
  approvable_scripts_json: string; max_workers: number; gate_before_push: number; gate_before_external: number; auto_build_after_spec: number;
  remember_decisions: number; on_plan_limit: 'pause' | 'other_agent'; orchestrator_thread_id: string | null; created_at: string; updated_at: string;
  archived_at: string | null;
};

export type CardRow = {
  id: string; board_id: string; key: string; title: string; body_md: string; column: CardColumn; position: number; pipeline_json: string;
  stage_index: number; thread_id: string | null; needs_you_reason: NeedsYouReason | null; needs_you_detail: string | null; branch: string | null;
  created_by: 'user' | 'orchestrator' | 'dot'; created_at: string; updated_at: string; done_at: string | null; stage_started_at: string | null;
  last_summary: string | null;
};

type RoleRow = { board_id: string; role: BoardRole; agent: Agent; model: string; effort: string | null; permission_mode: string; allowed_tools_json: string };

export type Actor = 'user' | 'orchestrator' | 'worker' | 'helper';

const parseList = (json: string): string[] => {
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
};

export function pipelineOf(card: Pick<CardRow, 'pipeline_json'>): StageRole[] {
  return parseList(card.pipeline_json).filter((role): role is StageRole => (STAGE_ROLES as string[]).includes(role));
}

/** "AGENT HUB" → "AH", "rue obscura" → "RO", "etsy" → "ETS". */
export function prefixFor(name: string): string {
  const words = name.toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const prefix = words.length > 1 ? words.slice(0, 3).map((word) => word[0]).join('') : (words[0] ?? 'B').slice(0, 3);
  return prefix || 'B';
}

export type BoardDeps = { db: Db; events: HubEvents; channel: SessionChannel; clock?: Clock };

export class BoardService {
  private readonly clock: Clock;

  constructor(private readonly deps: BoardDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  private now(): string {
    return iso(this.clock());
  }

  // ── Boards ───────────────────────────────────────────────────────────────

  private boardRow(id: string): BoardRow {
    const row = this.deps.db.prepare('SELECT * FROM boards WHERE id = ? AND archived_at IS NULL').get(id) as BoardRow | undefined;
    if (!row) {
      throw new NotFoundError('board not found');
    }
    return row;
  }

  boardOf(cardId: string): BoardRow {
    return this.boardRow(this.card(cardId).board_id);
  }

  list(): BoardSummary[] {
    const rows = this.deps.db.prepare('SELECT * FROM boards WHERE archived_at IS NULL ORDER BY created_at').all() as BoardRow[];
    return rows.map((row) => this.summary(row));
  }

  private summary(row: BoardRow): BoardSummary {
    const counts = this.deps.db.prepare(`SELECT "column" AS col, COUNT(*) AS n FROM cards WHERE board_id = ? AND "column" IN ('picked_up', 'needs_you') GROUP BY "column"`)
      .all(row.id) as Array<{ col: CardColumn; n: number }>;
    const count = (column: CardColumn) => counts.find((entry) => entry.col === column)?.n ?? 0;
    return { id: row.id, name: row.name, folder: row.folder, cardPrefix: row.card_prefix, running: count('picked_up'), needsYou: count('needs_you') };
  }

  create(input: { name: string; folder: string; cardPrefix?: string | undefined }): BoardDetail {
    const folder = realFolder(input.folder);
    let prefix = (input.cardPrefix?.trim().toUpperCase() || prefixFor(input.name)).replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (!prefix) {
      throw new ConflictError('the card prefix needs a letter or digit');
    }
    if (input.cardPrefix && this.deps.db.prepare('SELECT 1 FROM boards WHERE card_prefix = ?').get(prefix)) {
      throw new ConflictError(`another board already uses ${prefix}`);
    }
    for (let n = 2; this.deps.db.prepare('SELECT 1 FROM boards WHERE card_prefix = ?').get(prefix); n += 1) {
      prefix = `${prefix.replace(/\d+$/, '')}${n}`;
    }
    const id = newId(this.clock());
    const now = this.now();
    this.deps.db.transaction(() => {
      this.deps.db.prepare(`INSERT INTO boards (id, name, folder, card_prefix, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(id, input.name.trim(), folder, prefix, now, now);
      for (const role of defaultRoles()) {
        this.writeRole(id, role);
      }
    })();
    this.deps.events.publish({ type: 'board.changed', id });
    return this.detail(id);
  }

  detail(id: string): BoardDetail {
    const row = this.boardRow(id);
    const decisions = this.deps.db.prepare(`SELECT d.id, d.text, d.created_at, c.key FROM board_decisions d LEFT JOIN cards c ON c.id = d.source_card_id
        WHERE d.board_id = ? ORDER BY d.id`).all(id) as Array<{ id: number; text: string; created_at: string; key: string | null }>;
    const orchestrator = row.orchestrator_thread_id
      ? this.deps.db.prepare('SELECT s.cloudcli_session_id AS id FROM threads t JOIN thread_sessions s ON s.id = t.active_session_id WHERE t.id = ?')
        .get(row.orchestrator_thread_id) as { id: string } | undefined
      : undefined;
    return {
      ...this.summary(row),
      instructions: row.instructions,
      contextPaths: parseList(row.context_paths_json),
      approvableScripts: parseList(row.approvable_scripts_json),
      maxWorkers: row.max_workers,
      gateBeforePush: row.gate_before_push === 1,
      gateBeforeExternal: row.gate_before_external === 1,
      autoBuildAfterSpec: row.auto_build_after_spec === 1,
      rememberDecisions: row.remember_decisions === 1,
      onPlanLimit: row.on_plan_limit,
      orchestratorSessionId: orchestrator?.id ?? null,
      roles: this.roles(id),
      decisions: decisions.map((decision): BoardDecision => ({ id: decision.id, text: decision.text, sourceCardKey: decision.key, createdAt: decision.created_at })),
      allowableTools: [...ALLOWABLE_TOOLS],
    };
  }

  update(id: string, patch: {
    name?: string | undefined; instructions?: string | undefined; contextPaths?: string[] | undefined; approvableScripts?: string[] | undefined;
    maxWorkers?: number | undefined; autoBuildAfterSpec?: boolean | undefined; rememberDecisions?: boolean | undefined; onPlanLimit?: 'pause' | 'other_agent' | undefined;
    roles?: RoleConfig[] | undefined;
  }): BoardDetail {
    const row = this.boardRow(id);
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (column: string, value: unknown) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.name !== undefined) {
      set('name', patch.name.trim());
    }
    if (patch.instructions !== undefined) {
      set('instructions', patch.instructions);
    }
    if (patch.contextPaths !== undefined) {
      set('context_paths_json', JSON.stringify(this.checkContextPaths(row.folder, patch.contextPaths)));
    }
    if (patch.approvableScripts !== undefined) {
      set('approvable_scripts_json', JSON.stringify(this.checkScripts(row.folder, patch.approvableScripts)));
    }
    if (patch.maxWorkers !== undefined) {
      set('max_workers', patch.maxWorkers);
    }
    if (patch.autoBuildAfterSpec !== undefined) {
      set('auto_build_after_spec', patch.autoBuildAfterSpec ? 1 : 0);
    }
    if (patch.rememberDecisions !== undefined) {
      set('remember_decisions', patch.rememberDecisions ? 1 : 0);
    }
    if (patch.onPlanLimit !== undefined) {
      set('on_plan_limit', patch.onPlanLimit);
    }
    this.deps.db.transaction(() => {
      if (sets.length > 0) {
        set('updated_at', this.now());
        this.deps.db.prepare(`UPDATE boards SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
      }
      for (const role of patch.roles ?? []) {
        this.writeRole(id, this.checkRole(role));
      }
    })();
    this.deps.events.publish({ type: 'board.changed', id });
    return this.detail(id);
  }

  /** Context files the orchestrator and workers read: inside the board folder, and they must exist. */
  private checkContextPaths(folder: string, paths: string[]): string[] {
    return [...new Set(paths.map((entry) => entry.trim()).filter(Boolean))].map((entry) => {
      const absolute = path.resolve(folder, entry);
      let real: string;
      try {
        real = fs.realpathSync(absolute);
      } catch {
        throw new ConflictError(`${entry}: not found in the board folder`);
      }
      if (real !== folder && !real.startsWith(folder + path.sep)) {
        throw new ConflictError(`${entry}: outside the board folder`);
      }
      return path.relative(folder, real) || '.';
    });
  }

  /** Upload scripts Codex may ask to run (D2): files in the board folder, kept as paths relative to it. */
  private checkScripts(folder: string, scripts: string[]): string[] {
    return [...new Set(scripts.map((entry) => entry.trim()).filter(Boolean))].map((entry) => {
      const real = (() => {
        try {
          return fs.realpathSync(path.resolve(folder, entry));
        } catch {
          throw new ConflictError(`${entry}: not found in the board folder`);
        }
      })();
      if (!real.startsWith(folder + path.sep) || !fs.statSync(real).isFile()) {
        throw new ConflictError(`${entry}: must be a file inside the board folder`);
      }
      return path.relative(folder, real);
    });
  }

  private checkRole(role: RoleConfig): RoleConfig {
    if (!ROLES.includes(role.role)) {
      throw new ConflictError(`unknown role ${role.role}`);
    }
    if (!roleModes(role.agent).includes(role.permissionMode)) {
      throw new ConflictError(`${role.permissionMode} isn't a mode the hub offers for ${role.agent === 'claude' ? 'Claude Code' : 'Codex'}`);
    }
    if (role.role === 'orchestrator' && role.agent !== 'claude') {
      throw new ConflictError('the orchestrator runs on Claude Code (it needs live permission prompts)');
    }
    const bad = role.allowedTools.filter((tool) => !(ALLOWABLE_TOOLS as readonly string[]).includes(tool));
    if (bad.length > 0) {
      throw new ConflictError(`can't pre-allow ${bad.join(', ')}: only file and web tools can be, never the shell (push and uploads must always ask)`);
    }
    return role;
  }

  private writeRole(boardId: string, role: RoleConfig): void {
    // board_roles.model is NOT NULL; an empty string means "the agent's default".
    this.deps.db.prepare(`INSERT INTO board_roles (board_id, role, agent, model, effort, permission_mode, allowed_tools_json) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (board_id, role) DO UPDATE SET agent = excluded.agent, model = excluded.model, effort = excluded.effort,
          permission_mode = excluded.permission_mode, allowed_tools_json = excluded.allowed_tools_json`)
      .run(boardId, role.role, role.agent, role.model ?? '', role.effort, role.permissionMode, JSON.stringify(role.allowedTools));
  }

  roles(boardId: string): RoleConfig[] {
    const rows = this.deps.db.prepare('SELECT * FROM board_roles WHERE board_id = ?').all(boardId) as RoleRow[];
    return ROLES.map((role) => rows.find((row) => row.role === role)).filter((row): row is RoleRow => Boolean(row)).map((row) => ({
      role: row.role, agent: row.agent, model: row.model || null, effort: row.effort, permissionMode: row.permission_mode, allowedTools: parseList(row.allowed_tools_json),
    }));
  }

  role(boardId: string, role: BoardRole): RoleConfig {
    const found = this.roles(boardId).find((entry) => entry.role === role);
    if (!found) {
      throw new ConflictError(`this board has no ${ROLE_LABEL[role]} role`);
    }
    return found;
  }

  /** Hides a board; its cards and history stay in the database. Refused while a worker is on one of its cards. */
  archive(boardId: string): void {
    this.boardRow(boardId);
    if (this.deps.db.prepare(`SELECT 1 FROM cards WHERE board_id = ? AND "column" = 'picked_up'`).get(boardId)) {
      throw new ConflictError('a worker is on one of this board\'s cards; wait for it, or move the card out of Picked up first');
    }
    this.deps.db.transaction(() => {
      this.deps.db.prepare('UPDATE boards SET archived_at = ?, updated_at = ? WHERE id = ?').run(this.now(), this.now(), boardId);
      // Its cards' open Inbox items go with it: nothing would act on them any more.
      this.deps.db.prepare(`UPDATE inbox_items SET status = 'resolved', resolution = 'dismissed', resolved_at = ?
          WHERE status IN ('open', 'snoozed') AND card_id IN (SELECT id FROM cards WHERE board_id = ?)`).run(this.now(), boardId);
    })();
    const openCount = (this.deps.db.prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE status = 'open'").get() as { n: number }).n;
    this.deps.events.publish({ type: 'inbox.changed', id: boardId, openCount });
    this.deps.events.publish({ type: 'board.changed', id: boardId });
  }

  /** Closes open Inbox items left on cards of boards archived before archiving did that. */
  sweepArchived(): number {
    return this.deps.db.prepare(`UPDATE inbox_items SET status = 'resolved', resolution = 'dismissed', resolved_at = ?
        WHERE status IN ('open', 'snoozed') AND card_id IN (SELECT c.id FROM cards c JOIN boards b ON b.id = c.board_id WHERE b.archived_at IS NOT NULL)`)
      .run(this.now()).changes;
  }

  setOrchestratorThread(boardId: string, threadId: string): void {
    this.deps.db.prepare('UPDATE boards SET orchestrator_thread_id = ?, updated_at = ? WHERE id = ?').run(threadId, this.now(), boardId);
  }

  boardForOrchestratorThread(threadId: string): string | null {
    return (this.deps.db.prepare('SELECT id FROM boards WHERE orchestrator_thread_id = ? AND archived_at IS NULL').get(threadId) as { id: string } | undefined)?.id ?? null;
  }

  // ── Decisions ────────────────────────────────────────────────────────────

  remember(boardId: string, text: string, sourceCardId: string | null): BoardDecision {
    const board = this.boardRow(boardId);
    if (!board.remember_decisions) {
      throw new ConflictError('this board doesn\'t keep decisions (turned off in its settings)');
    }
    const result = this.deps.db.prepare('INSERT INTO board_decisions (board_id, text, source_card_id, created_at) VALUES (?, ?, ?, ?)')
      .run(boardId, text.trim(), sourceCardId, this.now());
    this.deps.events.publish({ type: 'board.changed', id: boardId });
    return this.detail(boardId).decisions.find((decision) => decision.id === Number(result.lastInsertRowid))!;
  }

  forget(boardId: string, decisionId: number): void {
    const result = this.deps.db.prepare('DELETE FROM board_decisions WHERE id = ? AND board_id = ?').run(decisionId, boardId);
    if (result.changes === 0) {
      throw new NotFoundError('decision not found');
    }
    this.deps.events.publish({ type: 'board.changed', id: boardId });
  }

  // ── Cards ────────────────────────────────────────────────────────────────

  card(id: string): CardRow {
    const row = this.deps.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as CardRow | undefined;
    if (!row) {
      throw new NotFoundError('card not found');
    }
    return row;
  }

  cardByKey(boardId: string, key: string): CardRow {
    const row = this.deps.db.prepare('SELECT * FROM cards WHERE board_id = ? AND key = ? COLLATE NOCASE').get(boardId, key.trim()) as CardRow | undefined;
    if (!row) {
      throw new NotFoundError(`no card ${key} on this board`);
    }
    return row;
  }

  cards(boardId: string): CardView[] {
    this.boardRow(boardId);
    const rows = this.deps.db.prepare(`SELECT * FROM cards WHERE board_id = ? ORDER BY "column", position`).all(boardId) as CardRow[];
    const roles = this.roles(boardId);
    return rows.map((row) => this.view(row, roles));
  }

  cardView(id: string): CardView {
    const row = this.card(id);
    return this.view(row, this.roles(row.board_id));
  }

  private view(row: CardRow, roles: RoleConfig[]): CardView {
    const { db } = this.deps;
    const pipeline = pipelineOf(row);
    const deps = db.prepare(`SELECT c.id, c.key, c.title, c."column" AS col FROM card_deps d JOIN cards c ON c.id = d.depends_on WHERE d.card_id = ? ORDER BY c.key`)
      .all(row.id) as Array<{ id: string; key: string; title: string; col: CardColumn }>;
    const dispatch = db.prepare(`SELECT d.attempt, s.agent, s.model, s.role, s.cloudcli_session_id FROM dispatches d LEFT JOIN thread_sessions s ON s.id = d.thread_session_id
        WHERE d.card_id = ? AND d.stage_index = ? ORDER BY d.attempt DESC LIMIT 1`).get(row.id, row.stage_index) as
      { attempt: number; agent: Agent | null; model: string | null; role: string | null; cloudcli_session_id: string | null } | undefined;
    const session = row.thread_id
      ? db.prepare('SELECT s.cloudcli_session_id AS id FROM threads t JOIN thread_sessions s ON s.id = t.active_session_id WHERE t.id = ?').get(row.thread_id) as { id: string } | undefined
      : undefined;
    const openItem = db.prepare("SELECT id FROM inbox_items WHERE card_id = ? AND status IN ('open', 'snoozed') ORDER BY created_at DESC LIMIT 1").get(row.id) as { id: string } | undefined;
    const stage = pipeline[row.stage_index];
    const roleFor = (name: StageRole | undefined) => (name ? roles.find((role) => role.role === name) : undefined);
    const finished = db.prepare(`SELECT d.stage_index, s.agent FROM dispatches d JOIN thread_sessions s ON s.id = d.thread_session_id
        WHERE d.card_id = ? AND d.status = 'finished' ORDER BY d.stage_index, d.attempt DESC`).all(row.id) as Array<{ stage_index: number; agent: Agent }>;
    const doneStages = pipeline.flatMap((role, index) => {
      const entry = finished.find((candidate) => candidate.stage_index === index);
      return entry ? [{ role, agent: entry.agent }] : [];
    });
    return {
      id: row.id,
      key: row.key,
      title: row.title,
      body: row.body_md,
      column: row.column,
      position: row.position,
      pipeline,
      stageIndex: row.stage_index,
      deps: deps.map((dep) => ({ id: dep.id, key: dep.key, title: dep.title, done: dep.col === 'done' })),
      sessionId: session?.id ?? null,
      current: row.column === 'picked_up' && stage && dispatch?.agent
        ? { role: stage, agent: dispatch.agent, model: dispatch.model, attempt: dispatch.attempt } : null,
      next: (row.column === 'ready' || row.column === 'draft' || row.column === 'needs_you') && stage && roleFor(stage)
        ? { role: stage, agent: roleFor(stage)!.agent } : null,
      needsYouReason: row.column === 'needs_you' ? row.needs_you_reason : null,
      needsYouDetail: row.column === 'needs_you' ? row.needs_you_detail : null,
      openItemId: openItem?.id ?? null,
      lastSummary: row.last_summary,
      stageStartedAt: row.stage_started_at,
      doneStages,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      doneAt: row.done_at,
    };
  }

  private nextPosition(boardId: string, column: CardColumn): number {
    return ((this.deps.db.prepare('SELECT MAX(position) AS p FROM cards WHERE board_id = ? AND "column" = ?').get(boardId, column) as { p: number | null }).p ?? 0) + 1;
  }

  private checkPipeline(pipeline: string[]): StageRole[] {
    if (pipeline.length === 0 || pipeline.length > 6) {
      throw new ConflictError('a card needs between 1 and 6 stages');
    }
    const bad = pipeline.filter((role) => !(STAGE_ROLES as string[]).includes(role));
    if (bad.length > 0) {
      throw new ConflictError(`unknown stage ${bad.join(', ')}; stages are spec, build, review and research`);
    }
    return pipeline as StageRole[];
  }

  createCard(boardId: string, input: { title: string; body?: string | undefined; pipeline?: string[] | undefined; deps?: string[] | undefined; column?: 'draft' | 'ready' | undefined },
    actor: 'user' | 'orchestrator' | 'dot'): CardView {
    const board = this.boardRow(boardId);
    const pipeline = this.checkPipeline(input.pipeline ?? ['build']);
    const column = input.column ?? 'draft';
    const id = newId(this.clock());
    const now = this.now();
    this.deps.db.transaction(() => {
      const number = (this.deps.db.prepare('SELECT next_card_number AS n FROM boards WHERE id = ?').get(boardId) as { n: number }).n;
      this.deps.db.prepare('UPDATE boards SET next_card_number = next_card_number + 1 WHERE id = ?').run(boardId);
      const key = `${board.card_prefix}-${String(number).padStart(3, '0')}`;
      this.deps.db.prepare(`INSERT INTO cards (id, board_id, key, title, body_md, "column", position, pipeline_json, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, boardId, key, input.title.trim(), input.body ?? '', column, this.nextPosition(boardId, column), JSON.stringify(pipeline), actor, now, now);
      this.setDeps(id, boardId, input.deps ?? []);
      // card_events.actor has no 'dot'; Dot's cards are recorded as the orchestrator's, and created_by keeps who it was.
      this.event(id, actor === 'dot' ? 'orchestrator' : actor, 'created', { column });
    })();
    this.publishCard(id, boardId);
    return this.cardView(id);
  }

  /** Dependencies on cards of the same board, never in a cycle. Accepts card ids or keys. */
  private setDeps(cardId: string, boardId: string, deps: string[]): void {
    const ids = [...new Set(deps.map((dep) => {
      const row = (this.deps.db.prepare('SELECT id, board_id FROM cards WHERE id = ?').get(dep) as { id: string; board_id: string } | undefined)
        ?? (this.deps.db.prepare('SELECT id, board_id FROM cards WHERE board_id = ? AND key = ? COLLATE NOCASE').get(boardId, dep) as { id: string; board_id: string } | undefined);
      if (!row || row.board_id !== boardId) {
        throw new ConflictError(`no card ${dep} on this board`);
      }
      if (row.id === cardId) {
        throw new ConflictError('a card can\'t wait on itself');
      }
      return row.id;
    }))];
    // Would any new dependency reach back to this card?
    const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
      if (from === target) {
        return true;
      }
      if (seen.has(from)) {
        return false;
      }
      seen.add(from);
      return (this.deps.db.prepare('SELECT depends_on FROM card_deps WHERE card_id = ?').all(from) as Array<{ depends_on: string }>)
        .some((row) => reaches(row.depends_on, target, seen));
    };
    for (const id of ids) {
      if (reaches(id, cardId)) {
        throw new ConflictError('that would make cards wait on each other in a loop');
      }
    }
    this.deps.db.prepare('DELETE FROM card_deps WHERE card_id = ?').run(cardId);
    for (const id of ids) {
      this.deps.db.prepare('INSERT INTO card_deps (card_id, depends_on) VALUES (?, ?)').run(cardId, id);
    }
  }

  /**
   * Edits a card. Moving it is limited: only the dispatcher puts a card in Picked up, and taking a card out of Picked up
   * stops its session. Moving to Ready hands it to the dispatcher.
   */
  updateCard(cardId: string, patch: {
    title?: string | undefined; body?: string | undefined; pipeline?: string[] | undefined; deps?: string[] | undefined;
    column?: CardColumn | undefined; position?: number | undefined;
  }, actor: Actor): CardView {
    const card = this.card(cardId);
    const now = this.now();
    let stop: string | null = null;
    this.deps.db.transaction(() => {
      if (patch.title !== undefined || patch.body !== undefined) {
        this.deps.db.prepare('UPDATE cards SET title = ?, body_md = ?, updated_at = ? WHERE id = ?')
          .run(patch.title?.trim() || card.title, patch.body ?? card.body_md, now, cardId);
      }
      if (patch.pipeline !== undefined) {
        if (card.column === 'picked_up') {
          throw new ConflictError('the stages can\'t change while a worker is on the card');
        }
        const pipeline = this.checkPipeline(patch.pipeline);
        this.deps.db.prepare('UPDATE cards SET pipeline_json = ?, stage_index = MIN(stage_index, ?), updated_at = ? WHERE id = ?')
          .run(JSON.stringify(pipeline), pipeline.length - 1, now, cardId);
      }
      if (patch.deps !== undefined) {
        this.setDeps(cardId, card.board_id, patch.deps);
      }
      if (patch.column !== undefined && patch.column !== card.column) {
        stop = this.move(card, patch.column, actor, patch.position);
      } else if (patch.position !== undefined) {
        this.deps.db.prepare('UPDATE cards SET position = ?, updated_at = ? WHERE id = ?').run(patch.position, now, cardId);
      }
    })();
    if (stop) {
      try {
        this.deps.channel.send({ type: 'chat.abort', sessionId: stop });
      } catch {
        // Not connected: the run ends on its own and the dispatcher ignores its result (the dispatch is abandoned).
      }
    }
    this.publishCard(cardId, card.board_id);
    return this.cardView(cardId);
  }

  /** Returns a CloudCLI session to stop, when a card leaves Picked up mid-run. */
  private move(card: CardRow, to: CardColumn, actor: Actor, position: number | undefined): string | null {
    if (to === 'picked_up' && actor !== 'helper') {
      throw new ConflictError('cards are picked up by the dispatcher: move it to Ready');
    }
    if (to === 'ready' && this.deps.db.prepare("SELECT 1 FROM inbox_items WHERE card_id = ? AND status IN ('open', 'snoozed')").get(card.id)) {
      throw new ConflictError(`${card.key} has an open item in your Inbox. Answer it there; the card moves on by itself.`);
    }
    let stop: string | null = null;
    // You (or the orchestrator) moved it on: the current attempt is over. Only a run in progress needs stopping.
    if (actor !== 'helper' && to !== 'needs_you') {
      const open = this.deps.db.prepare(`SELECT d.id, s.cloudcli_session_id FROM dispatches d LEFT JOIN thread_sessions s ON s.id = d.thread_session_id
          WHERE d.card_id = ? AND d.status IN ('claimed', 'started')`).all(card.id) as Array<{ id: string; cloudcli_session_id: string | null }>;
      for (const dispatch of open) {
        this.deps.db.prepare("UPDATE dispatches SET status = 'abandoned', error = ?, finished_at = ? WHERE id = ?")
          .run(`moved to ${to} by the ${actor}`, this.now(), dispatch.id);
        if (card.column === 'picked_up') {
          stop = dispatch.cloudcli_session_id ?? stop;
        }
      }
    }
    if (to === 'ready' && card.column === 'done') {
      // Done → Ready reopens the card from its first stage.
      this.deps.db.prepare('UPDATE cards SET stage_index = 0, done_at = NULL WHERE id = ?').run(card.id);
    }
    const now = this.now();
    this.deps.db.prepare(`UPDATE cards SET "column" = ?, position = ?, updated_at = ?,
        needs_you_reason = CASE WHEN ? = 'needs_you' THEN needs_you_reason ELSE NULL END,
        needs_you_detail = CASE WHEN ? = 'needs_you' THEN needs_you_detail ELSE NULL END,
        done_at = CASE WHEN ? = 'done' THEN ? ELSE done_at END WHERE id = ?`)
      .run(to, position ?? this.nextPosition(card.board_id, to), now, to, to, to, now, card.id);
    this.event(card.id, actor, 'moved', { from: card.column, to });
    return stop;
  }

  deleteCard(cardId: string): void {
    const card = this.card(cardId);
    if (card.column !== 'draft') {
      throw new ConflictError('only draft cards can be deleted; move a finished card to Done instead');
    }
    if (this.deps.db.prepare('SELECT 1 FROM dispatches WHERE card_id = ?').get(cardId) || this.deps.db.prepare('SELECT 1 FROM inbox_items WHERE card_id = ?').get(cardId)) {
      throw new ConflictError('this card already has work or inbox items attached; move it to Done instead');
    }
    this.deps.db.transaction(() => {
      this.deps.db.prepare('DELETE FROM card_deps WHERE depends_on = ? OR card_id = ?').run(cardId, cardId);
      this.deps.db.prepare('DELETE FROM card_events WHERE card_id = ?').run(cardId);
      this.deps.db.prepare('DELETE FROM cards WHERE id = ?').run(cardId);
    })();
    this.deps.events.publish({ type: 'board.changed', id: card.board_id });
  }

  events(cardId: string): CardEvent[] {
    this.card(cardId);
    return (this.deps.db.prepare('SELECT * FROM card_events WHERE card_id = ? ORDER BY at, id').all(cardId) as
      Array<{ id: number; at: string; actor: CardEvent['actor']; kind: string; detail_json: string }>)
      .map((row) => ({ id: row.id, at: row.at, actor: row.actor, kind: row.kind, detail: JSON.parse(row.detail_json) as Record<string, unknown> }));
  }

  event(cardId: string, actor: Actor, kind: string, detail: Record<string, unknown> = {}): void {
    this.deps.db.prepare('INSERT INTO card_events (card_id, at, actor, kind, detail_json) VALUES (?, ?, ?, ?, ?)')
      .run(cardId, this.now(), actor, kind, JSON.stringify(detail));
  }

  publishCard(cardId: string, boardId: string): void {
    this.deps.events.publish({ type: 'card.changed', id: cardId });
    this.deps.events.publish({ type: 'board.changed', id: boardId });
  }

  // ── What the orchestrator reads with every message ──────────────────────

  /** Board instructions, remembered decisions, context files and the column counts, as a block the UI hides. */
  orchestratorContext(boardId: string): string {
    const board = this.detail(boardId);
    const counts = this.deps.db.prepare('SELECT "column" AS col, COUNT(*) AS n FROM cards WHERE board_id = ? GROUP BY "column"').all(boardId) as Array<{ col: string; n: number }>;
    const count = (column: string) => counts.find((entry) => entry.col === column)?.n ?? 0;
    return [
      ORCHESTRATOR_CONTEXT_START,
      `Board "${board.name}" (cards ${board.cardPrefix}-…), folder ${board.folder}.`,
      `Cards: ${count('draft')} draft, ${count('ready')} ready, ${count('picked_up')} picked up, ${count('needs_you')} need the user, ${count('done')} done. Use list_cards for details.`,
      board.instructions.trim() ? `The user's instructions for this board:\n${board.instructions.trim()}` : 'No board instructions yet.',
      board.decisions.length > 0 ? `Decisions the user made (follow them):\n${board.decisions.map((decision) => `- ${decision.text}`).join('\n')}` : '',
      board.contextPaths.length > 0 ? `Context files (read them when planning): ${board.contextPaths.join(', ')}` : '',
      ORCHESTRATOR_CONTEXT_END,
    ].filter(Boolean).join('\n');
  }
}

export const ORCHESTRATOR_CONTEXT_START = '[Agent Hub board context]';
export const ORCHESTRATOR_CONTEXT_END = '[/Agent Hub board context]';

/** The orchestrator's own first lines: what it is and what its tools do. */
export function orchestratorPreamble(): string {
  return [
    'You are the orchestrator of an Agent Hub board. You plan work as cards; workers (other agent sessions) do the work.',
    'Use the agent-hub board tools: list_cards, get_card, create_card, update_card, move_card, remember_decision. Ask the user with ask_user when unsure.',
    'Break work into cards one worker can finish in one session. A card\'s stages run in order (spec, build, review, research); each stage is a worker session.',
    'Moving a card to Ready starts it as soon as its dependencies are done and a worker slot is free. Only the user and the hub move cards to Picked up.',
    'Never push, open pull requests or upload anything yourself, and don\'t do the workers\' work in this session.',
    'The board context block at the start of each message is from the hub: follow it.',
  ].join('\n');
}
