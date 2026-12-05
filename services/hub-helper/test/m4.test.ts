import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BoardService, defaultRoles, prefixFor } from '../src/boards.js';
import { ChatService } from '../src/chats.js';
import type { CloudCliEvent } from '../src/cloudcli/socket.js';
import type { BoardResponse, CardView } from '../src/contract.js';
import { Dispatcher } from '../src/dispatcher.js';
import { createHttpServer } from '../src/http.js';
import { LiveSessions } from '../src/live.js';
import { McpEndpoint } from '../src/mcp.js';
import { OrchestratorService } from '../src/orchestrator.js';
import { ThreadService } from '../src/threads.js';
import { FakeCloudCli, FakeClock, harness, silentLog, type Harness } from './helpers.js';

const ORIGIN = 'http://127.0.0.1:3100';
const H = { 'x-hub': '1', origin: ORIGIN };

/** A real git repository with one commit (workers' branches need one). */
function tempRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-board-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@localhost');
  fs.writeFileSync(path.join(dir, 'NOTES.md'), '# notes\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.mcp.json\n');
  git('add', '-A');
  git('commit', '-qm', 'start');
  return dir;
}

type World = Harness & {
  cloud: FakeCloudCli; threads: ThreadService; live: LiveSessions; boards: BoardService; dispatcher: Dispatcher; mcp: McpEndpoint;
  chats: ChatService; orchestrator: OrchestratorService; folder: string;
};

function world(): World {
  const clock = new FakeClock(Date.now());
  let dispatcher: Dispatcher | null = null;
  const h = harness({ clock });
  // The harness's approval service needs the stage hook; rebuild it with one.
  const cloud = new FakeCloudCli();
  const threads = new ThreadService(h.db, cloud, h.channel, `${ORIGIN}/mcp`, silentLog, clock.read);
  const live = new LiveSessions(h.channel);
  const boards = new BoardService({ db: h.db, events: h.events, channel: h.channel, clock: clock.read });
  const hooks = (h.service as unknown as { deps: { onStageApproved: unknown; beforeAction: unknown } }).deps;
  hooks.onStageApproved = ({ cardId, purpose }: { cardId: string; purpose: 'spec_review' | 'stage_review' }) => dispatcher?.onStageApproved(cardId, purpose);
  hooks.beforeAction = ({ cardId, cloudcliSessionId }: { cardId: string | null; cloudcliSessionId: string }) => dispatcher?.beforeApprovedAction(cardId, cloudcliSessionId);
  const mcp = new McpEndpoint({ db: h.db, approvals: h.service, threads, notifier: h.notifier, events: h.events, boards, clock: clock.read });
  let orchestrator: OrchestratorService | null = null;
  const chats = new ChatService({
    db: h.db, rest: cloud, channel: h.channel, threads, live, events: h.events, log: silentLog, looseRoot: path.join(os.tmpdir(), 'loose'),
    clock: clock.read, prefixFor: (threadId) => orchestrator?.prefixFor(threadId) ?? null,
  });
  orchestrator = new OrchestratorService(boards, threads, chats);
  dispatcher = new Dispatcher({ db: h.db, boards, threads, channel: h.channel, live, rest: cloud, events: h.events, notifier: h.notifier, log: silentLog, clock: clock.read });
  dispatcher.start();
  return { ...h, cloud, threads, live, boards, dispatcher, mcp, chats, orchestrator, folder: tempRepo() };
}

/** CloudCLI events reach every listener the way the real socket's do. */
function emit(w: World, event: CloudCliEvent): void {
  w.channel.emit('event', event);
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function tool(w: World, hubRef: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const answer = await w.mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { hub_ref: hubRef, ...args } } }) as
    { result: { content: Array<{ text: string }>; isError?: boolean } };
  return { text: answer.result.content[0]?.text ?? '', isError: Boolean(answer.result.isError) };
}

/** The session currently working on a card. */
function worker(w: World, card: CardView | string) {
  const id = typeof card === 'string' ? card : card.id;
  const row = w.db.prepare(`SELECT s.* FROM dispatches d JOIN thread_sessions s ON s.id = d.thread_session_id WHERE d.card_id = ? ORDER BY d.claimed_at DESC, d.rowid DESC LIMIT 1`)
    .get(id) as { cloudcli_session_id: string; hub_ref: string; agent: string; role: string; id: string } | undefined;
  assert.ok(row, 'a worker session');
  return row;
}

async function endTurn(w: World, sessionId: string, extra: Partial<CloudCliEvent> = {}) {
  emit(w, { kind: 'complete', sessionId, ...extra });
  await settle();
  await settle();
}

function setup(w: World, opts: { maxWorkers?: number; autoBuild?: boolean; onPlanLimit?: 'pause' | 'other_agent' } = {}) {
  const board = w.boards.create({ name: 'Agent Hub', folder: w.folder });
  w.boards.update(board.id, {
    instructions: 'Keep changes small.', maxWorkers: opts.maxWorkers ?? 2, autoBuildAfterSpec: opts.autoBuild ?? false,
    onPlanLimit: opts.onPlanLimit ?? 'pause', contextPaths: ['NOTES.md'],
  });
  w.boards.remember(board.id, 'Use TypeScript everywhere', null);
  return board;
}

// ── Boards and cards ─────────────────────────────────────────────────────────

test('a new board gets a prefix, the default roles, and numbered cards', () => {
  const w = world();
  assert.equal(prefixFor('Agent Hub'), 'AH');
  assert.equal(prefixFor('etsy'), 'ETS');
  const board = w.boards.create({ name: 'Agent Hub', folder: w.folder });
  assert.equal(board.cardPrefix, 'AH');
  assert.deepEqual(board.roles.map((role) => [role.role, role.agent, role.permissionMode]), [
    ['orchestrator', 'claude', 'board_rules'], ['spec', 'claude', 'board_rules'], ['build', 'codex', 'acceptEdits'],
    ['review', 'claude', 'board_rules'], ['research', 'claude', 'board_rules'],
  ]);
  assert.equal(w.boards.create({ name: 'Another Hub', folder: w.folder }).cardPrefix, 'AH2', 'prefixes stay unique');
  assert.throws(() => w.boards.create({ name: 'X', folder: w.folder, cardPrefix: 'AH' }), /already uses AH/);

  const a = w.boards.createCard(board.id, { title: 'First' }, 'user');
  const b = w.boards.createCard(board.id, { title: 'Second', pipeline: ['spec', 'build'], deps: [a.key] }, 'user');
  assert.deepEqual([a.key, b.key], ['AH-001', 'AH-002']);
  assert.deepEqual(b.deps.map((dep) => dep.key), ['AH-001']);
  assert.deepEqual(b.next, { role: 'spec', agent: 'claude' });
  assert.throws(() => w.boards.updateCard(a.id, { deps: [b.key] }, 'user'), /loop/);
  assert.throws(() => w.boards.updateCard(a.id, { deps: [a.key] }, 'user'), /itself/);
  assert.throws(() => w.boards.updateCard(a.id, { column: 'picked_up' }, 'user'), /picked up by the dispatcher/);
  assert.throws(() => w.boards.createCard(board.id, { title: 'x', pipeline: ['deploy'] }, 'user'), /unknown stage/);
  w.boards.deleteCard(b.id);
  assert.equal(w.boards.cards(board.id).length, 1);
});

test('board settings are checked: context files in the folder, no shell on an allowlist, Claude orchestrator, offered modes', () => {
  const w = world();
  const board = w.boards.create({ name: 'Agent Hub', folder: w.folder });
  assert.deepEqual(w.boards.update(board.id, { contextPaths: ['NOTES.md', 'NOTES.md'] }).contextPaths, ['NOTES.md']);
  assert.throws(() => w.boards.update(board.id, { contextPaths: ['../outside'] }), /not found|outside/);
  const build = defaultRoles()[2]!;
  assert.throws(() => w.boards.update(board.id, { roles: [{ ...defaultRoles()[1]!, allowedTools: ['Read', 'Bash'] }] }), /never the shell/);
  assert.throws(() => w.boards.update(board.id, { roles: [{ ...build, role: 'orchestrator' }] }), /orchestrator runs on Claude Code/);
  assert.throws(() => w.boards.update(board.id, { roles: [{ ...build, permissionMode: 'bypassPermissions' }] }), /isn't a mode/);
  const updated = w.boards.update(board.id, { roles: [{ ...build, agent: 'claude', permissionMode: 'acceptEdits', model: 'sonnet' }] });
  assert.deepEqual(updated.roles.find((role) => role.role === 'build'), { role: 'build', agent: 'claude', model: 'sonnet', effort: null, permissionMode: 'acceptEdits', allowedTools: [] });
});

// ── Dispatch ─────────────────────────────────────────────────────────────────

test('a Ready card is picked up: one claimed attempt, a worker brief, the role\'s mode and allowlist', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'Add a login button', body: 'On the home page.', pipeline: ['spec'], column: 'ready' }, 'user');
  await w.dispatcher.tick();

  const view = w.boards.cardView(card.id);
  assert.equal(view.column, 'picked_up');
  assert.deepEqual(view.current, { role: 'spec', agent: 'claude', model: null, attempt: 1 });
  assert.ok(view.stageStartedAt);
  assert.equal(w.cloud.created.length, 1);
  const first = w.channel.messages.at(-1)!;
  assert.match(first.content, /^You are running in an Agent Hub session\.\nYour hub_ref is hub_/);
  for (const part of ['Spec writer for card AH-001', 'Stage 1 of 1 ([spec])', 'docs/specs/AH-001.md', 'Keep changes small.', '- Use TypeScript everywhere',
    'Read these first: NOTES.md', 'On the home page.', 'report_result']) {
    assert.ok(first.content.includes(part), `brief has "${part}"`);
  }
  assert.equal(first.options.permissionMode, 'default', 'Board rules = Claude default…');
  const allowed = (first.options.toolsSettings as { allowedTools: string[] }).allowedTools;
  assert.ok(allowed.includes(`Edit(/${w.folder}/**)`) && allowed.includes(`Read(/${w.folder}/**)`), '…plus the role\'s file tools, in its folder only');
  assert.ok(!allowed.includes('Edit') && !allowed.includes('Write'), 'never a bare file tool (it would allow writes anywhere)');
  assert.ok(!allowed.some((tool) => tool.startsWith('Bash')), 'never the shell');
  assert.ok(fs.existsSync(path.join(w.folder, '.mcp.json')), 'Claude workers get the hub tools');

  // A second pass changes nothing.
  await w.dispatcher.tick();
  assert.equal(w.cloud.created.length, 1);
});

test('capacity and dependencies: one worker at a time, and a card waits for the cards it depends on', async () => {
  const w = world();
  const board = setup(w, { maxWorkers: 1 });
  const first = w.boards.createCard(board.id, { title: 'One', column: 'ready' }, 'user');
  const second = w.boards.createCard(board.id, { title: 'Two', column: 'ready', deps: [first.key] }, 'user');
  const third = w.boards.createCard(board.id, { title: 'Three', column: 'ready' }, 'user');
  await Promise.all([w.dispatcher.tick(), w.dispatcher.tick()]);
  assert.deepEqual(w.boards.cards(board.id).filter((card) => card.column === 'picked_up').map((card) => card.key), [first.key]);
  assert.equal(w.cloud.created.length, 1);

  await tool(w, worker(w, first).hub_ref, 'report_result', { status: 'done', summary: 'Done one.' });
  await endTurn(w, worker(w, first).cloudcli_session_id);
  assert.equal(w.boards.cardView(first.id).column, 'done');
  await w.dispatcher.tick();
  // Two is now unblocked and comes first by position; Three waits for the slot.
  assert.equal(w.boards.cardView(second.id).column, 'picked_up');
  assert.equal(w.boards.cardView(third.id).column, 'ready');
});

test('spec → build: the spec is reviewed in the Inbox; approving starts the build on Codex in the same card thread', async () => {
  const w = world();
  const board = setup(w, { autoBuild: true });
  const card = w.boards.createCard(board.id, { title: 'Audio preview', pipeline: ['spec', 'build'], column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const spec = worker(w, card);
  await tool(w, spec.hub_ref, 'report_result', { status: 'done', summary: 'Spec in docs/specs/AH-001.md' });
  await endTurn(w, spec.cloudcli_session_id);

  let view = w.boards.cardView(card.id);
  assert.equal(view.column, 'needs_you');
  assert.equal(view.needsYouReason, 'review');
  assert.equal(view.lastSummary, 'Spec in docs/specs/AH-001.md');
  const item = w.db.prepare('SELECT id, purpose, title, primary_label FROM inbox_items WHERE card_id = ?').get(card.id) as { id: string; purpose: string; title: string; primary_label: string };
  assert.deepEqual([item.purpose, item.title, item.primary_label], ['spec_review', 'AH-001 spec ready: Audio preview', 'Approve the spec']);
  assert.throws(() => w.boards.updateCard(card.id, { column: 'ready' }, 'user'), /open item in your Inbox/);

  const messagesBefore = w.channel.messages.length;
  await w.service.approve(item.id, null, 'desktop');
  assert.equal(w.channel.messages.length, messagesBefore, 'the spec writer isn\'t messaged: its stage is over');
  view = w.boards.cardView(card.id);
  assert.equal(view.column, 'ready', 'auto build: straight to Ready');
  assert.equal(view.stageIndex, 1);
  await w.dispatcher.tick();
  view = w.boards.cardView(card.id);
  assert.deepEqual([view.column, view.current?.role, view.current?.agent], ['picked_up', 'build', 'codex']);
  const build = worker(w, card);
  assert.notEqual(build.cloudcli_session_id, spec.cloudcli_session_id);
  const brief = w.channel.messages.at(-1)!;
  assert.equal(brief.sessionId, build.cloudcli_session_id);
  assert.ok(brief.content.includes('The previous stage (Spec writer) reported:\nSpec in docs/specs/AH-001.md'));
  assert.ok(brief.content.includes('git branch ah-001'));
  assert.ok(brief.content.includes('request_approval'), 'Codex gets the gate rules');
  assert.equal(brief.options.permissionMode, 'acceptEdits');
  assert.equal(w.boards.cardView(card.id).sessionId, build.cloudcli_session_id, 'the card opens on its current session');

  await tool(w, build.hub_ref, 'report_result', { status: 'done', summary: 'Built and tested.' });
  await endTurn(w, build.cloudcli_session_id);
  view = w.boards.cardView(card.id);
  assert.equal(view.column, 'done');
  assert.deepEqual(view.doneStages, [{ role: 'spec', agent: 'claude' }, { role: 'build', agent: 'codex' }]);
});

test('without "start building as soon as I approve", an approved spec waits in Draft at the build stage', async () => {
  const w = world();
  const board = setup(w, { autoBuild: false });
  const card = w.boards.createCard(board.id, { title: 'X', pipeline: ['spec', 'build'], column: 'ready' }, 'user');
  await w.dispatcher.tick();
  await tool(w, worker(w, card).hub_ref, 'report_result', { status: 'done', summary: 'Spec.' });
  await endTurn(w, worker(w, card).cloudcli_session_id);
  const item = w.db.prepare('SELECT id FROM inbox_items WHERE card_id = ?').get(card.id) as { id: string };
  await w.service.approve(item.id, null, 'phone');
  const view = w.boards.cardView(card.id);
  assert.deepEqual([view.column, view.stageIndex, view.next?.role], ['draft', 1, 'build']);
});

test('no report: one nudge in the same session, then Needs you', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card);
  await endTurn(w, session.cloudcli_session_id);
  assert.equal(w.boards.cardView(card.id).column, 'picked_up');
  assert.match(w.channel.messages.at(-1)!.content, /You ended your turn without calling report_result/);
  await endTurn(w, session.cloudcli_session_id);
  const view = w.boards.cardView(card.id);
  assert.deepEqual([view.column, view.needsYouReason], ['needs_you', 'error']);
  assert.match(view.needsYouDetail ?? '', /without a report/);
});

test('errors retry twice in the same session, then Needs you; a stop goes straight to Needs you', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card).cloudcli_session_id;
  for (const attempt of [2, 3]) {
    w.live.onEvent({ kind: 'error', sessionId: session, error: 'model overloaded' });
    await endTurn(w, session, { success: false });
    const view = w.boards.cardView(card.id);
    assert.deepEqual([view.column, view.current?.attempt], ['picked_up', attempt]);
    assert.match(w.channel.messages.at(-1)!.content, /Your last turn ended with an error: model overloaded/);
    assert.equal(w.channel.messages.at(-1)!.sessionId, session, 'same session, with its context');
  }
  w.live.onEvent({ kind: 'error', sessionId: session, error: 'model overloaded' });
  await endTurn(w, session, { success: false });
  assert.match(w.boards.cardView(card.id).needsYouDetail ?? '', /failed 3 times/);
  assert.equal(w.cloud.created.length, 1, 'never a second session');

  // Stopped by hand.
  const other = w.boards.createCard(board.id, { title: 'Y', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  await endTurn(w, worker(w, other).cloudcli_session_id, { aborted: true });
  assert.match(w.boards.cardView(other.id).needsYouDetail ?? '', /stopped/);
  // Back to Ready: the same session continues.
  w.boards.updateCard(other.id, { column: 'ready' }, 'user');
  await w.dispatcher.tick();
  assert.match(w.channel.messages.at(-1)!.content, /The user moved the card back to Ready\. Continue the Builder stage/);
});

test('a plan limit pauses the card, or hands the stage to the other agent', async () => {
  const w = world();
  const board = setup(w, { onPlanLimit: 'pause' });
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card).cloudcli_session_id;
  w.live.onEvent({ kind: 'error', sessionId: session, error: 'You have hit your usage limit. Try again at 5pm.' });
  await endTurn(w, session, { success: false });
  assert.deepEqual([w.boards.cardView(card.id).column, w.boards.cardView(card.id).needsYouReason], ['needs_you', 'plan_limit']);
  assert.equal(w.notifier.pings.at(-1)?.need, 'paused: plan limit');

  w.boards.update(board.id, { onPlanLimit: 'other_agent' });
  const next = w.boards.createCard(board.id, { title: 'Y', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const codex = worker(w, next);
  assert.equal(codex.agent, 'codex');
  w.live.onEvent({ kind: 'error', sessionId: codex.cloudcli_session_id, error: '429 Too Many Requests' });
  await endTurn(w, codex.cloudcli_session_id, { success: false });
  const view = w.boards.cardView(next.id);
  assert.deepEqual([view.column, view.current?.agent], ['picked_up', 'claude']);
  const brief = w.channel.messages.at(-1)!;
  assert.match(brief.content, /Codex was on this stage and hit its plan limit/);
  assert.equal(brief.options.permissionMode, 'default');
});

test('blocked: a question in the Inbox; your answer resumes the worker and the card goes back to Picked up', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card);
  await tool(w, session.hub_ref, 'report_result', { status: 'blocked', summary: 'Which database: SQLite or Postgres?' });
  await endTurn(w, session.cloudcli_session_id);
  assert.deepEqual([w.boards.cardView(card.id).column, w.boards.cardView(card.id).needsYouReason], ['needs_you', 'question']);
  const item = w.db.prepare("SELECT id, kind, body_md FROM inbox_items WHERE card_id = ?").get(card.id) as { id: string; kind: string; body_md: string };
  assert.deepEqual([item.kind, item.body_md], ['question', 'Which database: SQLite or Postgres?']);

  await w.service.sendBack(item.id, 'SQLite', 'phone');
  assert.equal(w.channel.messages.at(-1)!.content, 'The user answered: SQLite');
  w.live.onEvent({ kind: 'text', sessionId: session.cloudcli_session_id, seq: 1, role: 'assistant', content: 'Using SQLite.' });
  assert.equal(w.boards.cardView(card.id).column, 'picked_up');
  await tool(w, session.hub_ref, 'report_result', { status: 'done', summary: 'Done with SQLite.' });
  await endTurn(w, session.cloudcli_session_id);
  assert.equal(w.boards.cardView(card.id).column, 'done');
});

test('taking a card out of Picked up stops its worker; the run\'s end is then ignored', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card).cloudcli_session_id;
  w.boards.updateCard(card.id, { column: 'draft' }, 'user');
  assert.deepEqual(w.channel.framesOfType('chat.abort'), [{ type: 'chat.abort', sessionId: session }]);
  await endTurn(w, session, { aborted: true });
  assert.equal(w.boards.cardView(card.id).column, 'draft');
});

test('after a restart nothing starts twice: a half-started attempt is parked, a finished run is judged', async () => {
  const w = world();
  const board = setup(w);
  // A claim that never got its session (hub-helper died in between).
  const half = w.boards.createCard(board.id, { title: 'Half', column: 'ready' }, 'user');
  w.db.prepare(`UPDATE cards SET "column" = 'picked_up' WHERE id = ?`).run(half.id);
  w.db.prepare(`INSERT INTO dispatches (id, card_id, stage_index, attempt, status, claimed_at) VALUES ('d-half', ?, 0, 1, 'claimed', ?)`).run(half.id, new Date().toISOString());
  // A worker that reported and finished while hub-helper was down.
  const done = w.boards.createCard(board.id, { title: 'Finished', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, done);
  await tool(w, session.hub_ref, 'report_result', { status: 'done', summary: 'All good.' });
  const created = w.cloud.created.length;

  const restarted = new Dispatcher({ db: w.db, boards: w.boards, threads: w.threads, channel: w.channel, live: new LiveSessions(w.channel), rest: w.cloud,
    events: w.events, notifier: w.notifier, log: silentLog });
  await restarted.recover();
  await restarted.tick();
  assert.equal(w.cloud.created.length, created, 'no new session');
  assert.deepEqual([w.boards.cardView(half.id).column, w.boards.cardView(half.id).needsYouReason], ['needs_you', 'error']);
  assert.equal((w.db.prepare("SELECT status FROM dispatches WHERE id = 'd-half'").get() as { status: string }).status, 'abandoned');
  assert.equal(w.boards.cardView(done.id).column, 'done');
});

test('an interrupted approval parks the card; approving resumes the worker and the card goes back to work', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'Release', pipeline: ['review'], column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card).cloudcli_session_id;
  await w.service.onEvent({ kind: 'permission_request', sessionId: session, requestId: 'r1', toolName: 'Bash', input: { command: 'git push' }, timestamp: new Date(w.clock.now).toISOString() });
  w.clock.advance(16 * 60_000);
  await w.service.sweep();
  await w.service.onEvent({ kind: 'complete', sessionId: session });
  await endTurn(w, session);
  const view = w.boards.cardView(card.id);
  assert.deepEqual([view.column, view.needsYouReason], ['needs_you', 'approval']);
  assert.ok(view.openItemId);
  await w.service.approve(view.openItemId!, null, 'phone');
  w.live.onEvent({ kind: 'tool_use', sessionId: session, seq: 1, toolName: 'Bash', timestamp: new Date(w.clock.now + 1000).toISOString() });
  assert.equal(w.boards.cardView(card.id).column, 'picked_up');
});

// ── Orchestrator ─────────────────────────────────────────────────────────────

test('the orchestrator: first message starts its thread with the board context; its tools work on its board only', async () => {
  const w = world();
  const board = setup(w);
  const { sessionId } = await w.orchestrator.send(board.id, { content: 'Plan the login work', attachments: [], force: false });
  const first = w.channel.messages.at(-1)!;
  assert.equal(first.sessionId, sessionId);
  assert.match(first.content, /You are the orchestrator of an Agent Hub board/);
  assert.match(first.content, /\[Agent Hub board context\][\s\S]*Keep changes small\.[\s\S]*Use TypeScript everywhere[\s\S]*\[\/Agent Hub board context\]\n\nPlan the login work$/);
  assert.equal(w.boards.detail(board.id).orchestratorSessionId, sessionId);
  const hubRef = (w.db.prepare('SELECT hub_ref FROM thread_sessions WHERE cloudcli_session_id = ?').get(sessionId) as { hub_ref: string }).hub_ref;

  const created = await tool(w, hubRef, 'create_card', { title: 'Login button', body: 'Top right', stages: ['spec', 'build'], ready: false });
  assert.match(created.text, /^Created AH-001 \[Draft\] Login button · stages spec → build/);
  await tool(w, hubRef, 'create_card', { title: 'Logout', waits_on: ['AH-001'] });
  assert.match((await tool(w, hubRef, 'list_cards')).text, /AH-002 \[Draft\] Logout · stages build \(at build\) · waits on AH-001/);
  assert.match((await tool(w, hubRef, 'move_card', { key: 'ah-001', to: 'ready' })).text, /Moved AH-001 \[Ready\]/);
  assert.match((await tool(w, hubRef, 'move_card', { key: 'AH-001', to: 'picked_up' })).isError ? 'refused' : 'allowed', /refused/);
  assert.match((await tool(w, hubRef, 'remember_decision', { text: 'Buttons go top right', card: 'AH-001' })).text, /Remembered/);
  assert.equal(w.boards.detail(board.id).decisions.at(-1)?.sourceCardKey, 'AH-001');
  assert.match((await tool(w, hubRef, 'get_card', { key: 'AH-001' })).text, /Top right/);
  const events = w.boards.events(w.boards.cardByKey(board.id, 'AH-001').id);
  assert.deepEqual(events.map((event) => [event.actor, event.kind]).slice(0, 2), [['orchestrator', 'created'], ['orchestrator', 'moved']]);

  // A worker can't use them.
  const card = w.boards.createCard(board.id, { title: 'Worker card', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  assert.equal((await tool(w, worker(w, card).hub_ref, 'list_cards')).isError, true);

  // Later messages carry fresh context; history hides it.
  w.cloud.addSession(sessionId, { provider: 'claude', folder: w.folder });
  await w.chats.send(sessionId, { content: 'What is blocked?', attachments: [], force: false });
  const second = w.channel.messages.filter((message) => message.sessionId === sessionId).at(-1)!;
  assert.match(second.content, /^\[Agent Hub board context\][\s\S]*decisions[\s\S]*Buttons go top right[\s\S]*\n\nWhat is blocked\?$/i);
  w.cloud.say(sessionId, 'user', second.content);
  const history = await w.chats.history(sessionId, 10, 0);
  assert.equal(history.messages.at(-1)!.content, 'What is blocked?');
});

// ── HTTP ─────────────────────────────────────────────────────────────────────

test('board routes: create, settings, cards, moves, events, decisions', async () => {
  const w = world();
  const mcp = w.mcp;
  const app = await createHttpServer({
    config: { allowedOrigins: [ORIGIN], ownerTailscaleLogin: null, mcpToken: 'm'.repeat(40) },
    db: w.db, approvals: w.service, threads: w.threads, mcp, events: w.events, log: silentLog, health: () => ({ ok: true }), maxApprovalTimeoutMinutes: 90,
    boards: w.boards, orchestrator: w.orchestrator, chats: w.chats,
  });
  const created = await app.inject({ method: 'POST', url: '/api/boards', headers: H, payload: { name: 'Site', folder: w.folder } });
  assert.equal(created.statusCode, 200);
  const boardId = created.json().id as string;
  assert.equal((await app.inject({ method: 'POST', url: '/api/boards', headers: H, payload: { name: 'X', folder: '/no/such' } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'GET', url: '/api/boards' })).json()[0].name, 'Site');

  const patched = await app.inject({ method: 'PATCH', url: `/api/boards/${boardId}`, headers: H, payload: { maxWorkers: 3, instructions: 'Be brief.' } });
  assert.deepEqual([patched.json().maxWorkers, patched.json().instructions], [3, 'Be brief.']);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/boards/${boardId}`, headers: H, payload: { gateBeforePush: false } })).statusCode, 400, 'gates aren\'t settable');

  const card = (await app.inject({ method: 'POST', url: `/api/boards/${boardId}/cards`, headers: H, payload: { title: 'Hero image', pipeline: ['research'] } })).json();
  assert.equal(card.key, 'SIT-001');
  const moved = await app.inject({ method: 'PATCH', url: `/api/cards/${card.id}`, headers: H, payload: { column: 'done' } });
  assert.equal(moved.json().column, 'done');
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/cards/${card.id}`, headers: H, payload: { column: 'picked_up' } })).statusCode, 409);
  const board = (await app.inject({ method: 'GET', url: `/api/boards/${boardId}` })).json() as BoardResponse;
  assert.equal(board.cards[0]?.doneAt !== null, true);
  const events = (await app.inject({ method: 'GET', url: `/api/cards/${card.id}/events` })).json() as Array<{ kind: string }>;
  assert.deepEqual(events.map((event) => event.kind), ['created', 'moved']);

  w.boards.remember(boardId, 'Prefer WebP', null);
  const decisionId = w.boards.detail(boardId).decisions[0]!.id;
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/boards/${boardId}/decisions/${decisionId}`, headers: H })).statusCode, 200);
  assert.equal(w.boards.detail(boardId).decisions.length, 0);
  const draft = (await app.inject({ method: 'POST', url: `/api/boards/${boardId}/cards`, headers: H, payload: { title: 'Throwaway' } })).json();
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/cards/${draft.id}`, headers: H })).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/boards/${boardId}`, headers: H })).statusCode, 200);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/boards' })).json(), []);
  assert.equal((await app.inject({ method: 'GET', url: `/api/boards/${boardId}` })).statusCode, 404);
  await app.close();
});

// ── Found live (M4): Codex can't write .git; reconnect replays; sends right after a run ──

test('Codex builds: the hub puts the folder on the card branch and commits the work (Codex can\'t write .git)', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'Add shout', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: w.folder, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'ah-001');
  const brief = w.channel.messages.at(-1)!.content;
  assert.match(brief, /The hub has put this folder on the git branch ah-001/);
  assert.match(brief, /don't create branches or commit/);
  assert.match(brief, /request_approval with the command "git push -u origin ah-001"/);

  // Codex edits a file (it can), then asks to push: approving commits first, then the hub runs the push.
  fs.writeFileSync(path.join(w.folder, 'greet.js'), 'export const shout = (n) => n.toUpperCase();\n');
  const session = worker(w, card);
  const asked = await tool(w, session.hub_ref, 'request_approval', { command: 'git push -u origin ah-001', reason: 'publish the branch' });
  assert.equal(asked.isError, false, asked.text);
  await endTurn(w, session.cloudcli_session_id);
  const view = w.boards.cardView(card.id);
  assert.deepEqual([view.column, view.needsYouReason], ['needs_you', 'approval']);
  await w.service.approve(view.openItemId!, null, 'desktop');
  assert.equal(git('status', '--porcelain'), '', 'committed before the push');
  assert.match(git('log', '-1', '--format=%s%n%b'), /^AH-001: Add shout[\s\S]*Committed by Agent Hub for a Codex worker\./);
  assert.deepEqual(w.actions.map((action) => action.argv), [['git', 'push', '-u', 'origin', 'ah-001']]);

  // The hub sends Codex the push result; it works again (card back to Picked up) and reports done with one more change.
  w.live.onEvent({ kind: 'text', sessionId: session.cloudcli_session_id, seq: 1, role: 'assistant', content: 'Pushed.', timestamp: new Date(w.clock.now + 1000).toISOString() });
  assert.equal(w.boards.cardView(card.id).column, 'picked_up');
  fs.appendFileSync(path.join(w.folder, 'greet.js'), '// done\n');
  await tool(w, session.hub_ref, 'report_result', { status: 'done', summary: 'shout() added' });
  await endTurn(w, session.cloudcli_session_id);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-list', '--count', 'main..ah-001'), '2');
  assert.equal(w.boards.cardView(card.id).column, 'done');
  assert.deepEqual(w.boards.events(card.id).filter((event) => event.kind === 'git').map((event) => event.detail.action), ['switched', 'committed', 'committed']);
});

test('a reconnect replaying the turn that asked doesn\'t pull the card back from Needs you', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card);
  const before = new Date(w.clock.now - 60_000).toISOString();
  await tool(w, session.hub_ref, 'ask_user', { question: 'Which one?' });
  assert.equal(w.boards.cardView(card.id).column, 'needs_you');
  // Replayed events of that same turn (old timestamps), then live ones while the question is still open: both ignored.
  w.live.onEvent({ kind: 'tool_use', sessionId: session.cloudcli_session_id, seq: 1, toolName: 'Bash', timestamp: before });
  w.live.onEvent({ kind: 'text', sessionId: session.cloudcli_session_id, seq: 2, role: 'assistant', content: 'Waiting.', timestamp: new Date(w.clock.now + 1000).toISOString() });
  assert.equal(w.boards.cardView(card.id).column, 'needs_you');
});

test('no report twice: the attempt ends, so later activity in that session doesn\'t revive the card', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card).cloudcli_session_id;
  await endTurn(w, session);
  await endTurn(w, session);
  assert.equal((w.db.prepare('SELECT status FROM dispatches WHERE card_id = ?').get(card.id) as { status: string }).status, 'failed');
  w.clock.advance(5000);
  w.live.onEvent({ kind: 'text', sessionId: session, seq: 1, role: 'assistant', content: 'hi', timestamp: new Date(w.clock.now).toISOString() });
  assert.equal(w.boards.cardView(card.id).column, 'needs_you');
});

test('hub messages sent as a run ends are retried while CloudCLI still says it is in progress', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  const session = worker(w, card).cloudcli_session_id;
  w.channel.busy.add(session);
  setTimeout(() => w.channel.busy.delete(session), 700);
  await endTurn(w, session);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.match(w.channel.messages.at(-1)!.content, /without calling report_result/);
});

test('moving a parked card to Done or Draft closes its attempt', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  await tool(w, worker(w, card).hub_ref, 'report_result', { status: 'blocked', summary: 'Need a key' });
  await endTurn(w, worker(w, card).cloudcli_session_id);
  assert.equal((w.db.prepare('SELECT status FROM dispatches WHERE card_id = ?').get(card.id) as { status: string }).status, 'started');
  w.boards.updateCard(card.id, { column: 'done' }, 'user');
  assert.equal((w.db.prepare('SELECT status FROM dispatches WHERE card_id = ?').get(card.id) as { status: string }).status, 'abandoned');
  assert.deepEqual(w.channel.framesOfType('chat.abort'), [], 'nothing was running, nothing to stop');
});

test('archiving a board closes its cards\' open Inbox items', async () => {
  const w = world();
  const board = setup(w);
  const card = w.boards.createCard(board.id, { title: 'X', column: 'ready' }, 'user');
  await w.dispatcher.tick();
  await tool(w, worker(w, card).hub_ref, 'report_result', { status: 'blocked', summary: 'Need a key' });
  await endTurn(w, worker(w, card).cloudcli_session_id);
  assert.equal(w.service.openCount(), 1);
  w.boards.archive(board.id);
  assert.equal(w.service.openCount(), 0);
  assert.equal((w.db.prepare('SELECT resolution FROM inbox_items WHERE card_id = ?').get(card.id) as { resolution: string }).resolution, 'dismissed');
});
