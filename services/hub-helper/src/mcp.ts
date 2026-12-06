/**
 * The hub tools agents call (BUILD-PLAN.md section 3, "MCP tools").
 *
 * A minimal, stateless MCP server over HTTP: each POST carries one JSON-RPC
 * message (or a batch) and gets a JSON answer. No SDK: the protocol surface is
 * small, and a minimal server was verified against Codex 0.173 and Claude Code
 * in M1 (BUILD-PLAN.md section 12).
 *
 * Every tool needs a `hub_ref` naming a live hub session. Without one the call
 * does nothing and says so: the server is registered globally for Codex (D1),
 * so it must be inert in sessions the hub didn't start.
 */
import fs from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { NotApprovableError } from './approvals/approvable.js';
import type { ApprovalService } from './approvals/service.js';
import { STAGE_ROLES, type BoardService } from './boards.js';
import type { CardView, Repeat } from './contract.js';
import type { DotService } from './dot.js';
import { iso, newId, type Clock, type Db } from './db.js';
import type { HubEvents } from './events.js';
import { mimeFor } from './media.js';
import type { Notifier } from './telegram.js';
import type { ThreadService } from './threads.js';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

type JsonRpcRequest = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: unknown };
type JsonRpcResponse = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

const hubRef = z.string().min(1).describe('Your hub_ref, from the first message of this session.');
const boardName = z.string().max(100).optional().describe('Dot only: the board\'s name or card prefix. Orchestrators leave it out.');

const TOOLS = {
  request_approval: {
    description: 'Codex only: ask the user to approve one gated command (git push, gh pr create, or a registered upload script). '
      + 'Then end your turn; the hub runs it once if approved and sends you the output as your next message.',
    input: z.object({ hub_ref: hubRef, command: z.string().min(1).max(4000), reason: z.string().max(1000) }),
  },
  request_install: {
    description: 'Codex only: ask the user to install dependencies (your sandbox has no network). Exact versions only. '
      + 'Then end your turn; the hub installs them once if approved (install scripts off unless you ask) and sends you the output.',
    input: z.object({
      hub_ref: hubRef,
      manager: z.enum(['npm', 'pnpm', 'pip', 'cargo']),
      add: z.array(z.string().min(1).max(214)).max(20).default([]).describe('Packages with exact versions, like left-pad@1.3.0 (pip: requests==2.32.3).'),
      from_lockfile: z.boolean().default(false).describe('Install what the lockfile (or requirements.txt) lists, instead of or besides adding packages.'),
      allow_scripts: z.boolean().default(false).describe('Only if a package can\'t work without its install or build scripts; the user sees this.'),
      reason: z.string().max(1000),
    }),
  },
  request_review: {
    description: 'Ask the user to review a deliverable (audio, images, text) before you continue. Then end your turn; '
      + 'their approval or feedback arrives as your next message.',
    input: z.object({
      hub_ref: hubRef,
      title: z.string().min(1).max(200),
      category: z.enum(['media', 'listing', 'code', 'other']).default('other'),
      steps: z.array(z.object({ ok: z.boolean(), text: z.string().max(300) })).max(20).default([]),
      files: z.array(z.string()).max(20).default([]).describe('Paths inside your working folder.'),
      primary_label: z.string().max(60).optional(),
    }),
  },
  ask_user: {
    description: 'Ask the user a question you cannot answer yourself. Then end your turn; the answer arrives as your next message.',
    input: z.object({ hub_ref: hubRef, question: z.string().min(1).max(2000) }),
  },
  report_result: {
    description: 'Report the outcome of your task when you finish.',
    input: z.object({ hub_ref: hubRef, status: z.enum(['done', 'blocked', 'needs_review']), summary: z.string().min(1).max(4000) }),
  },
  // ── Board tools: the orchestrator's (BUILD-PLAN.md section 6) ──
  list_cards: {
    description: 'Orchestrator: list the cards on your board, optionally one column.',
    input: z.object({ hub_ref: hubRef, column: z.enum(['draft', 'ready', 'picked_up', 'needs_you', 'done']).optional(), board: boardName }),
  },
  get_card: {
    description: 'Orchestrator: one card in full: description, stages, dependencies, the latest report and recent events.',
    input: z.object({ hub_ref: hubRef, key: z.string().min(1).describe('The card key, like AH-012.'), board: boardName }),
  },
  create_card: {
    description: 'Orchestrator: add a card. Stages run in order; each is one worker session. Put it in Ready to start it when its dependencies are done.',
    input: z.object({
      hub_ref: hubRef,
      title: z.string().min(1).max(200),
      body: z.string().max(20_000).default('').describe('What to do, and how to tell it is done.'),
      stages: z.array(z.enum(STAGE_ROLES as [string, ...string[]])).min(1).max(6).default(['build']),
      waits_on: z.array(z.string()).max(20).default([]).describe('Keys of cards that must be done first.'),
      ready: z.boolean().default(false).describe('true puts it in Ready (it starts by itself); false leaves it in Draft.'),
      board: boardName,
    }),
  },
  update_card: {
    description: 'Orchestrator: change a card\'s title, description, stages or dependencies.',
    input: z.object({
      hub_ref: hubRef,
      key: z.string().min(1),
      title: z.string().min(1).max(200).optional(),
      body: z.string().max(20_000).optional(),
      stages: z.array(z.enum(STAGE_ROLES as [string, ...string[]])).min(1).max(6).optional(),
      waits_on: z.array(z.string()).max(20).optional(),
      board: boardName,
    }),
  },
  move_card: {
    description: 'Orchestrator: move a card to draft, ready, needs_you or done. Only the hub moves cards to picked_up.',
    input: z.object({ hub_ref: hubRef, key: z.string().min(1), to: z.enum(['draft', 'ready', 'needs_you', 'done']), board: boardName }),
  },
  remember_decision: {
    description: 'Orchestrator: save a decision the user made, so every later worker and plan on this board follows it.',
    input: z.object({ hub_ref: hubRef, text: z.string().min(3).max(1000), card: z.string().optional().describe('The card it came from, if any.'), board: boardName }),
  },
  // ── Dot's tools ──
  board_status: {
    description: 'Dot: what each board you watch has waiting for the user, working, ready and done. Optionally one board.',
    input: z.object({ hub_ref: hubRef, board: boardName }),
  },
  list_inbox: {
    description: 'Dot: what is open (or snoozed) in the user\'s inbox.',
    input: z.object({ hub_ref: hubRef }),
  },
  schedule_reminder: {
    description: 'Dot: remind the user at a time (a Telegram ping outside quiet hours, and on the Dot screen). Use the user\'s local time zone.',
    input: z.object({
      hub_ref: hubRef,
      text: z.string().min(1).max(300),
      at: z.string().min(10).max(40).describe('ISO 8601 with offset, like 2026-12-05T12:15:00-05:00.'),
      repeat: z.enum(['daily', 'weekdays', 'weekly', 'monthly']).optional().describe('monthly: the same day each month (the 29th to 31st fall back to the month\'s last day).'),
    }),
  },
  list_reminders: {
    description: 'Dot: the reminders that are still to come.',
    input: z.object({ hub_ref: hubRef }),
  },
  cancel_reminder: {
    description: 'Dot: cancel a reminder by its id (from list_reminders).',
    input: z.object({ hub_ref: hubRef, id: z.string().min(1) }),
  },
} as const;

type ToolName = keyof typeof TOOLS;

const BOARD_TOOLS = new Set<ToolName>(['list_cards', 'get_card', 'create_card', 'update_card', 'move_card', 'remember_decision']);
const DOT_TOOLS = new Set<ToolName>(['board_status', 'list_inbox', 'schedule_reminder', 'list_reminders', 'cancel_reminder']);

const COLUMN_LABEL = { draft: 'Draft', ready: 'Ready', picked_up: 'Picked up', needs_you: 'Needs you', done: 'Done' } as const;

function cardLine(card: CardView): string {
  const waits = card.deps.filter((dep) => !dep.done).map((dep) => dep.key);
  return `${card.key} [${COLUMN_LABEL[card.column]}] ${card.title} · stages ${card.pipeline.join(' → ')} (at ${card.pipeline[card.stageIndex] ?? 'end'})`
    + (waits.length ? ` · waits on ${waits.join(', ')}` : '')
    + (card.column === 'needs_you' && card.needsYouDetail ? ` · ${card.needsYouDetail}` : '');
}

export type McpDeps = {
  db: Db;
  approvals: ApprovalService;
  threads: ThreadService;
  notifier: Notifier;
  events: HubEvents;
  boards?: BoardService;
  dot?: DotService;
  clock?: Clock;
};

const text = (value: string, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) });

export class McpEndpoint {
  private readonly clock: Clock;

  constructor(private readonly deps: McpDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  /** Handles one HTTP body. Returns null when nothing should be sent back (only notifications). */
  async handle(body: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(body)) {
      const answers = (await Promise.all(body.map((message) => this.handleOne(message)))).filter((answer): answer is JsonRpcResponse => answer !== null);
      return answers.length > 0 ? answers : null;
    }
    return this.handleOne(body);
  }

  private async handleOne(message: unknown): Promise<JsonRpcResponse | null> {
    const request = message as JsonRpcRequest;
    if (!request || typeof request !== 'object' || typeof request.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const isNotification = request.id === undefined;
    const reply = (result: unknown): JsonRpcResponse | null => (isNotification ? null : { jsonrpc: '2.0', id: request.id ?? null, result });
    const fail = (code: number, errorMessage: string): JsonRpcResponse | null =>
      (isNotification ? null : { jsonrpc: '2.0', id: request.id ?? null, error: { code, message: errorMessage } });

    switch (request.method) {
      case 'initialize': {
        const asked = (request.params as { protocolVersion?: string } | undefined)?.protocolVersion;
        return reply({
          protocolVersion: asked && SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'agent-hub', version: '0.1.0' },
          instructions: 'Agent Hub tools. Each needs your hub_ref; outside Agent Hub sessions they do nothing.',
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({
          tools: Object.entries(TOOLS).map(([name, tool]) => ({
            name,
            description: tool.description,
            inputSchema: z.toJSONSchema(tool.input, { io: 'input' }),
          })),
        });
      case 'tools/call': {
        const params = request.params as { name?: string; arguments?: unknown } | undefined;
        const name = params?.name as ToolName | undefined;
        if (!name || !(name in TOOLS)) {
          return fail(-32602, `Unknown tool: ${String(params?.name)}`);
        }
        return reply(await this.callTool(name, params?.arguments ?? {}));
      }
      default:
        if (request.method.startsWith('notifications/')) {
          return null;
        }
        return fail(-32601, `Method not found: ${request.method}`);
    }
  }

  private async callTool(name: ToolName, args: unknown) {
    const parsed = TOOLS[name].input.safeParse(args);
    if (!parsed.success) {
      return text(`Invalid arguments: ${parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ')}`, true);
    }
    const input = parsed.data as { hub_ref: string } & Record<string, unknown>;
    const session = this.deps.threads.sessionByHubRef(input.hub_ref);
    if (!session) {
      return text('Not an Agent Hub session: this tool does nothing outside sessions Agent Hub started.', true);
    }

    if (BOARD_TOOLS.has(name)) {
      return this.boardTool(name, session, input);
    }
    if (DOT_TOOLS.has(name)) {
      return this.dotTool(name, session, input);
    }

    try {
      switch (name) {
        case 'request_approval': {
          if (session.agent !== 'codex') {
            return text('Claude sessions get live permission prompts; just run the command and wait for the answer.', true);
          }
          const { command, reason } = input as unknown as { command: string; reason: string };
          const approval = await this.deps.approvals.recordAgentRequest(session.id, command, reason);
          return text(`Recorded as approval ${approval.id}: ${approval.summary}\nEnd your turn now. If the user approves, the hub runs it once and sends you the output as your next message.`);
        }
        case 'request_install': {
          if (session.agent !== 'codex') {
            return text('Claude sessions can run the install command directly; the user is asked live.', true);
          }
          const request = input as unknown as { manager: 'npm' | 'pnpm' | 'pip' | 'cargo'; add: string[]; from_lockfile: boolean; allow_scripts: boolean; reason: string };
          const approval = await this.deps.approvals.recordInstallRequest(session.id,
            { manager: request.manager, add: request.add, fromLockfile: request.from_lockfile, allowScripts: request.allow_scripts }, request.reason);
          return text(`Recorded as approval ${approval.id}: ${approval.summary}\nEnd your turn now. If the user approves, the hub runs it once and sends you the output as your next message.`);
        }
        case 'request_review':
          return text(await this.createReview(session, input as unknown as z.infer<typeof TOOLS.request_review.input>));
        case 'ask_user':
          return text(this.createQuestion(session, (input as unknown as { question: string }).question));
        case 'report_result':
          return text(this.recordResult(session, input as unknown as z.infer<typeof TOOLS.report_result.input>));
        default:
          return text('unknown tool', true);
      }
    } catch (error) {
      if (error instanceof NotApprovableError) {
        return text(`Not approvable: ${error.message}`, true);
      }
      return text((error as Error).message, true);
    }
  }

  /** Dot's own tools: reminders, the inbox, board status. Only in Dot's session. */
  private dotTool(name: ToolName, session: { thread_id: string }, input: Record<string, unknown>) {
    const dot = this.deps.dot;
    if (!dot || !dot.isDotThread(session.thread_id)) {
      return text('This tool is for Dot only.', true);
    }
    try {
      switch (name) {
        case 'board_status':
          return text(dot.boardStatus((input.board as string | undefined) ?? null));
        case 'list_inbox':
          return text(dot.inboxSummary());
        case 'schedule_reminder': {
          const reminder = dot.addReminder({ text: input.text as string, at: input.at as string, repeat: (input.repeat as Repeat | undefined) ?? null }, 'dot');
          return text(`Scheduled ${reminder.id}: "${reminder.text}" at ${new Date(reminder.dueAt).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
            + `${reminder.repeat ? `, ${reminder.repeat}` : ''}.`);
        }
        case 'list_reminders': {
          const reminders = dot.reminders();
          return text(reminders.length ? reminders.map((reminder) => `${reminder.id}: ${reminder.text} · ${reminder.dueAt}${reminder.repeat ? ` · ${reminder.repeat}` : ''}`).join('\n') : 'No reminders.');
        }
        case 'cancel_reminder':
          dot.cancelReminder(input.id as string);
          return text('Cancelled.');
        default:
          return text('unknown tool', true);
      }
    } catch (error) {
      return text((error as Error).message, true);
    }
  }

  /** Board tools: a board's orchestrator on its own board, or Dot on the board it names. */
  private boardTool(name: ToolName, session: { thread_id: string }, input: Record<string, unknown>) {
    const boards = this.deps.boards;
    let boardId = boards?.boardForOrchestratorThread(session.thread_id) ?? null;
    if (boards && !boardId && this.deps.dot?.isDotThread(session.thread_id)) {
      if (typeof input.board !== 'string' || !input.board.trim()) {
        return text('Say which board: pass its name or card prefix in `board`.', true);
      }
      try {
        boardId = this.deps.dot.boardByName(input.board);
      } catch (error) {
        return text((error as Error).message, true);
      }
    }
    if (!boards || !boardId) {
      return text('Board tools are for a board\'s orchestrator, and for Dot.', true);
    }
    const isDot = this.deps.dot?.isDotThread(session.thread_id) ?? false;
    const get = <T>(key: string) => input[key] as T;
    try {
      switch (name) {
        case 'list_cards': {
          const column = get<string | undefined>('column');
          const cards = boards.cards(boardId).filter((card) => !column || card.column === column);
          return text(cards.length ? cards.map(cardLine).join('\n') : 'No cards.');
        }
        case 'get_card': {
          const card = boards.cardView(boards.cardByKey(boardId, get<string>('key')).id);
          const events = boards.events(card.id).slice(-8).map((event) => `${event.at.slice(0, 16).replace('T', ' ')} ${event.actor} ${event.kind} ${JSON.stringify(event.detail)}`);
          return text([cardLine(card), '', card.body || '(no description)', card.lastSummary ? `\nLatest report: ${card.lastSummary}` : '',
            events.length ? `\nRecent events:\n${events.join('\n')}` : ''].filter(Boolean).join('\n'));
        }
        case 'create_card': {
          const card = boards.createCard(boardId, {
            title: get<string>('title'), body: get<string>('body'), pipeline: get<string[]>('stages'), deps: get<string[]>('waits_on'),
            column: get<boolean>('ready') ? 'ready' : 'draft',
          }, isDot ? 'dot' : 'orchestrator');
          return text(`Created ${cardLine(card)}`);
        }
        case 'update_card': {
          const card = boards.cardByKey(boardId, get<string>('key'));
          const updated = boards.updateCard(card.id, {
            title: get<string | undefined>('title'), body: get<string | undefined>('body'), pipeline: get<string[] | undefined>('stages'), deps: get<string[] | undefined>('waits_on'),
          }, 'orchestrator');
          return text(`Updated ${cardLine(updated)}`);
        }
        case 'move_card': {
          const card = boards.cardByKey(boardId, get<string>('key'));
          const moved = boards.updateCard(card.id, { column: get<'draft' | 'ready' | 'needs_you' | 'done'>('to') }, 'orchestrator');
          return text(`Moved ${cardLine(moved)}`);
        }
        case 'remember_decision': {
          const key = get<string | undefined>('card');
          const source = key ? boards.cardByKey(boardId, key).id : null;
          const decision = boards.remember(boardId, get<string>('text'), source);
          return text(`Remembered: ${decision.text}`);
        }
        default:
          return text('unknown tool', true);
      }
    } catch (error) {
      return text((error as Error).message, true);
    }
  }

  private cardFor(threadId: string): string | null {
    return (this.deps.db.prepare('SELECT card_id FROM threads WHERE id = ?').get(threadId) as { card_id: string | null } | undefined)?.card_id ?? null;
  }

  private insertItem(session: { thread_id: string; cloudcli_session_id: string }, fields: {
    kind: 'review' | 'question'; category: string; title: string; body?: string | null; steps?: unknown[]; primaryLabel?: string | null;
  }): { id: string; cardId: string | null } {
    const id = newId(this.clock());
    const cardId = this.cardFor(session.thread_id);
    this.deps.db.prepare(`INSERT INTO inbox_items (id, kind, category, card_id, thread_id, cloudcli_session_id, title, body_md, steps_json,
        primary_label, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`)
      .run(id, fields.kind, fields.category, cardId, session.thread_id, session.cloudcli_session_id, fields.title,
        fields.body ?? null, JSON.stringify(fields.steps ?? []), fields.primaryLabel ?? null, iso(this.clock()));
    if (cardId) {
      const now = iso(this.clock());
      this.deps.db.prepare(`UPDATE cards SET "column" = 'needs_you', needs_you_reason = ?, updated_at = ? WHERE id = ? AND "column" <> 'done'`)
        .run(fields.kind, now, cardId);
      this.deps.events.publish({ type: 'card.changed', id: cardId });
    }
    this.deps.events.publish({ type: 'inbox.changed', id, openCount: this.deps.approvals.openCount() });
    return { id, cardId };
  }

  private async createReview(session: { thread_id: string; cloudcli_session_id: string },
    input: z.infer<typeof TOOLS.request_review.input>): Promise<string> {
    const folder = (this.deps.db.prepare('SELECT folder FROM threads WHERE id = ?').get(session.thread_id) as { folder: string }).folder;
    const root = fs.realpathSync(folder);
    const files = input.files.map((file) => {
      let real: string;
      try {
        real = fs.realpathSync(path.resolve(root, file));
      } catch {
        throw new Error(`file not found: ${file}`);
      }
      if (!real.startsWith(`${root}${path.sep}`)) {
        throw new Error(`file is outside your working folder: ${file}`);
      }
      const mime = mimeFor(real);
      if (!mime) {
        throw new Error(`the inbox can't preview ${path.extname(real) || 'this file type'}: ${file}`);
      }
      return { real, mime, bytes: fs.statSync(real).size };
    });
    const { id } = this.insertItem(session, {
      kind: 'review', category: input.category, title: input.title, steps: input.steps, primaryLabel: input.primary_label ?? 'Approve and continue',
    });
    files.forEach((file, ordinal) => {
      this.deps.db.prepare('INSERT INTO inbox_media (id, item_id, ordinal, root, path, mime, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(newId(this.clock()), id, ordinal, root, file.real, file.mime, file.bytes);
    });
    void this.deps.notifier.notify({ dedupeKey: `inbox:${id}`, targetKind: 'inbox_item', targetId: id, title: input.title,
      need: 'ready for your review', linkPath: `/inbox/${id}` });
    return `Sent to the user's inbox for review (${files.length} file${files.length === 1 ? '' : 's'}). End your turn now; their decision arrives as your next message.`;
  }

  private createQuestion(session: { thread_id: string; cloudcli_session_id: string }, question: string): string {
    const { id } = this.insertItem(session, { kind: 'question', category: 'other', title: question.split('\n')[0]?.slice(0, 200) ?? 'Question', body: question });
    void this.deps.notifier.notify({ dedupeKey: `inbox:${id}`, targetKind: 'inbox_item', targetId: id, title: 'A question from an agent',
      need: 'needs your answer', linkPath: `/inbox/${id}` });
    return 'Asked the user. End your turn now; the answer arrives as your next message.';
  }

  private recordResult(session: { thread_id: string }, input: z.infer<typeof TOOLS.report_result.input>): string {
    const cardId = this.cardFor(session.thread_id);
    if (cardId) {
      this.deps.db.prepare("INSERT INTO card_events (card_id, at, actor, kind, detail_json) VALUES (?, ?, 'worker', 'reported', ?)")
        .run(cardId, iso(this.clock()), JSON.stringify({ status: input.status, summary: input.summary }));
      this.deps.events.publish({ type: 'card.changed', id: cardId });
    }
    return 'Recorded.';
  }
}
