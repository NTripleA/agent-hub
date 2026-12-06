import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BoardService } from '../src/boards.js';
import { ChatService } from '../src/chats.js';
import type { DotView, UsageResponse } from '../src/contract.js';
import { iso } from '../src/db.js';
import { DotService } from '../src/dot.js';
import { createHttpServer } from '../src/http.js';
import { LiveSessions } from '../src/live.js';
import { McpEndpoint } from '../src/mcp.js';
import { formatPing, TelegramNotifier } from '../src/telegram.js';
import { ThreadService } from '../src/threads.js';
import { claudeTokensByDay, codexPlanFrom, codexTokensByDay, UsageService } from '../src/usage.js';
import { FakeCloudCli, FakeClock, harness, silentLog, type Harness } from './helpers.js';

const ORIGIN = 'http://127.0.0.1:3100';
const H = { 'x-hub': '1', origin: ORIGIN };

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** A local time today, as epoch ms. */
function today(hh: number, mm = 0): number {
  const date = new Date();
  date.setHours(hh, mm, 0, 0);
  return date.getTime();
}

type World = Harness & { cloud: FakeCloudCli; threads: ThreadService; chats: ChatService; boards: BoardService; dot: DotService; mcp: McpEndpoint; dataDir: string };

function world(at = today(12)): World {
  const clock = new FakeClock(at);
  const h = harness({ clock });
  const cloud = new FakeCloudCli();
  const threads = new ThreadService(h.db, cloud, h.channel, `${ORIGIN}/mcp`, silentLog, clock.read);
  const live = new LiveSessions(h.channel);
  const boards = new BoardService({ db: h.db, events: h.events, channel: h.channel, clock: clock.read });
  let dot: DotService | null = null;
  const chats = new ChatService({ db: h.db, rest: cloud, channel: h.channel, threads, live, events: h.events, log: silentLog, looseRoot: tmp('loose-'),
    clock: clock.read, prefixFor: (threadId) => dot?.prefixFor(threadId) ?? null });
  const dataDir = tmp('hub-data-');
  dot = new DotService({ db: h.db, threads, chats, boards, notifier: h.notifier, events: h.events, log: silentLog, dataDir, clock: clock.read });
  const mcp = new McpEndpoint({ db: h.db, approvals: h.service, threads, notifier: h.notifier, events: h.events, boards, dot, clock: clock.read });
  return { ...h, cloud, threads, chats, boards, dot, mcp, dataDir };
}

async function tool(w: World, hubRef: string, name: string, args: Record<string, unknown> = {}) {
  const answer = await w.mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { hub_ref: hubRef, ...args } } }) as
    { result: { content: Array<{ text: string }>; isError?: boolean } };
  return { text: answer.result.content[0]?.text ?? '', isError: Boolean(answer.result.isError) };
}

// ── Dot ──────────────────────────────────────────────────────────────────────

test('Dot starts in its own folder with a memory file; every message carries its context, hidden in history', async () => {
  const w = world();
  const repo = tmp('repo-');
  const board = w.boards.create({ name: 'Site', folder: repo });
  w.boards.createCard(board.id, { title: 'Hero image', column: 'draft' }, 'user');
  const { sessionId } = await w.dot.send({ content: 'What is going on?', attachments: [], force: false });
  const folder = path.join(w.dataDir, 'dot');
  assert.ok(fs.existsSync(path.join(folder, 'MEMORY.md')));
  assert.ok(fs.existsSync(path.join(folder, '.mcp.json')), 'Dot gets the hub tools');
  const first = w.channel.messages.at(-1)!;
  assert.equal(first.sessionId, sessionId);
  assert.match(first.content, /You are Dot, the user's assistant in Agent Hub/);
  assert.match(first.content, /\[Agent Hub board context\][\s\S]*Quiet hours: 22:00–07:00[\s\S]*Site \(SIT\): 0 ready[\s\S]*\n\nWhat is going on\?$/);
  assert.deepEqual((first.options.toolsSettings as { allowedTools: string[] }).allowedTools.filter((tool) => !tool.startsWith('mcp__')),
    [`Read(/${folder}/**)`, `Edit(/${folder}/**)`], 'its own folder only');
  assert.equal(w.dot.view().sessionId, sessionId);

  w.cloud.addSession(sessionId, { provider: 'claude', folder });
  await w.dot.send({ content: 'And now?', attachments: [], force: false });
  const second = w.channel.messages.at(-1)!;
  assert.match(second.content, /^\[Agent Hub board context\][\s\S]*\n\nAnd now\?$/);
  w.cloud.say(sessionId, 'user', second.content);
  assert.equal((await w.chats.history(sessionId, 5, 0)).messages.at(-1)!.content, 'And now?');
  assert.equal((await w.chats.list()).folders.flatMap((entry) => entry.chats).some((chat) => chat.sessionId === sessionId), false, 'Dot isn\'t a chat in the list');
});

test('reminders: fire as pings, wait out quiet hours, repeat, cancel', async () => {
  const w = world(today(21, 50));
  const reminder = w.dot.addReminder({ text: 'Check the budget notes', at: iso(today(21, 55)), repeat: null }, 'user');
  w.dot.addReminder({ text: 'Stand-up', at: iso(today(21, 56)), repeat: 'daily' }, 'dot');
  assert.throws(() => w.dot.addReminder({ text: 'x', at: iso(today(20)), repeat: null }, 'user'), /has passed/);

  w.clock.advance(6 * 60_000); // 21:56: both due, not quiet yet
  await w.dot.fireReminders();
  assert.deepEqual(w.notifier.pings.map((ping) => [ping.title, ping.need, ping.linkPath]), [
    ['Check the budget notes', 'a reminder from Dot', '/dot/'], ['Stand-up', 'a reminder from Dot', '/dot/'],
  ]);
  const left = w.dot.reminders();
  assert.deepEqual(left.map((entry) => entry.text), ['Stand-up'], 'the daily one comes back tomorrow');
  assert.equal(new Date(left[0]!.dueAt).getDate(), new Date(today(21, 56) + 86_400_000).getDate());
  assert.ok(!w.dot.reminders().some((entry) => entry.id === reminder.id));

  // In quiet hours: held until they end.
  const late = w.dot.addReminder({ text: 'Late one', at: iso(today(23)), repeat: null }, 'user');
  w.clock.now = today(23, 1);
  await w.dot.fireReminders();
  assert.equal(w.notifier.pings.length, 2);
  const held = w.dot.reminders().find((entry) => entry.id === late.id)!;
  assert.equal(held.deferredByQuietHours, true);
  assert.equal(new Date(held.dueAt).getHours(), 7);
  w.clock.now = Date.parse(held.dueAt) + 1000;
  await w.dot.fireReminders();
  assert.equal(w.notifier.pings.at(-1)!.title, 'Late one');

  w.dot.cancelReminder(w.dot.reminders()[0]!.id);
  assert.deepEqual(w.dot.reminders(), []);
});

test('the morning check: only after you\'ve talked to Dot, once a day, with the overnight activity', async () => {
  const w = world(today(6, 30));
  await w.dot.tick();
  assert.equal(w.channel.messages.length, 0, 'no Dot chat yet: nothing runs');
  const repo = tmp('repo-');
  const board = w.boards.create({ name: 'Site', folder: repo });
  const { sessionId } = await w.dot.send({ content: 'Hi', attachments: [], force: false });
  w.cloud.addSession(sessionId, { provider: 'claude', folder: path.join(w.dataDir, 'dot') });
  const card = w.boards.createCard(board.id, { title: 'Hero image', column: 'draft' }, 'user');
  w.boards.updateCard(card.id, { column: 'done' }, 'user');

  await w.dot.tick();
  assert.equal(w.channel.messages.length, 1, 'before 07:00: not yet');
  assert.match(w.dot.view().statusLine, /Watching 1 board · next check 7:00 AM/);
  w.clock.now = today(7, 5);
  await w.dot.tick();
  const morning = w.channel.messages.at(-1)!.content;
  assert.match(morning, /\[Agent Hub morning check\]/);
  assert.match(morning, /Site:\n- SIT-001 Hero image was created\n- SIT-001 Hero image → Done/);
  assert.equal(w.notifier.pings.at(-1)!.need, 'Dot\'s morning summary is ready');
  await w.dot.tick();
  assert.equal(w.channel.messages.filter((message) => message.content.includes('[Agent Hub morning check]')).length, 1, 'once a day');

  // A summary run inside quiet hours doesn't ping.
  const pings = w.notifier.pings.length;
  w.clock.now = today(23, 30);
  await w.dot.morningCheck();
  assert.equal(w.notifier.pings.length, pings);

  w.dot.updateSettings({ morningEnabled: false });
  assert.match(w.dot.view().statusLine, /morning check off/);
  assert.throws(() => w.dot.updateSettings({ quietStart: '25:00' }), /HH:MM/);
});

test('Dot\'s tools: only in Dot\'s session; reminders, inbox, board status, and board tools by name', async () => {
  const w = world();
  const board = w.boards.create({ name: 'Site', folder: tmp('repo-') });
  const { sessionId } = await w.dot.send({ content: 'Hi', attachments: [], force: false });
  const hubRef = (w.db.prepare('SELECT hub_ref FROM thread_sessions WHERE cloudcli_session_id = ?').get(sessionId) as { hub_ref: string }).hub_ref;

  const at = new Date(w.clock.now + 3_600_000).toISOString();
  assert.match((await tool(w, hubRef, 'schedule_reminder', { text: 'Review notes', at })).text, /^Scheduled .*: "Review notes"/);
  assert.match((await tool(w, hubRef, 'list_reminders')).text, /Review notes/);
  assert.equal((await tool(w, hubRef, 'create_card', { title: 'No board' })).isError, true);
  assert.match((await tool(w, hubRef, 'create_card', { title: 'Hero image', board: 'sit' })).text, /^Created SIT-001/);
  assert.equal(w.boards.cards(board.id)[0]!.createdBy, 'dot');
  assert.match((await tool(w, hubRef, 'board_status')).text, /Site \(SIT\)\nDraft: SIT-001 Hero image/);
  assert.equal((await tool(w, hubRef, 'list_inbox')).text, 'The inbox is empty.');
  assert.equal((await tool(w, hubRef, 'board_status', { board: 'Nope' })).isError, true);

  // Another session can't use them.
  const started = await w.threads.start({ folder: tmp('chat-'), agent: 'claude', message: 'hello' });
  assert.equal((await tool(w, started.hubRef, 'schedule_reminder', { text: 'x', at })).isError, true);
  assert.equal((await tool(w, started.hubRef, 'list_cards', { board: 'SIT' })).isError, true);
});

// ── Telegram ─────────────────────────────────────────────────────────────────

test('Telegram: pings can be turned off (the test still goes), and "minimal" leaves titles out', async () => {
  const h = harness();
  const sent: string[] = [];
  const notifier = new TelegramNotifier(h.db, { botToken: 't', chatId: 'c' }, 'https://hub.example', silentLog,
    async (_url, body) => { sent.push(String(body.text)); return { ok: true, status: 200, json: { result: { message_id: 1 } } }; });
  assert.equal(formatPing({ dedupeKey: 'k', targetKind: 'card', targetId: 'x', title: 'AH-1 Secret project', need: 'needs you', linkPath: '/board/' }, 'https://hub.example', 'minimal'),
    'Agent Hub · needs you\nhttps://hub.example/board/');
  h.db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('telegram.enabled', 'false', '')").run();
  await notifier.notify({ dedupeKey: 'a', targetKind: 'card', targetId: 'x', title: 'T', need: 'n' });
  await notifier.notify({ dedupeKey: 'b', targetKind: 'card', targetId: 'x', title: 'Test ping', need: 'n', force: true });
  assert.equal(sent.length, 1);
  h.db.prepare("UPDATE settings SET value_json = 'true' WHERE key = 'telegram.enabled'").run();
  h.db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('telegram.detail', '\"minimal\"', '')").run();
  await notifier.notify({ dedupeKey: 'c', targetKind: 'card', targetId: 'x', title: 'AH-1 Secret project', need: 'needs you', linkPath: '/board/' });
  assert.equal(sent.at(-1), 'Agent Hub · needs you\nhttps://hub.example/board/');
});

// ── Usage ────────────────────────────────────────────────────────────────────

test('ChatGPT plan: limits from the newest Codex session, stale after 6 hours, unavailable without one', () => {
  const dir = tmp('codex-');
  const file = path.join(dir, 'rollout-x.jsonl');
  const at = '2026-12-05T10:08:29.279Z';
  fs.writeFileSync(file, [
    JSON.stringify({ timestamp: '2026-12-05T10:00:00Z', type: 'session_meta', payload: {} }),
    JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', rate_limits: {
      primary: { used_percent: 13, window_minutes: 10080, resets_at: 1796888341 }, secondary: { used_percent: 40, window_minutes: 300, resets_at: 1796800000 }, plan_type: 'plus' } } }),
  ].join('\n'));
  const fresh = codexPlanFrom(file, Date.parse(at) + 60_000);
  assert.equal(fresh.status, 'ok');
  assert.equal(fresh.plan, 'plus');
  assert.deepEqual(fresh.windows.map((window) => [window.label, window.percent]), [['5-hour window', 40], ['This week', 13]]);
  assert.equal(fresh.windows[1]!.resetsAt, new Date(1796888341 * 1000).toISOString());
  assert.equal(codexPlanFrom(file, Date.parse(at) + 7 * 3_600_000).status, 'stale');
  assert.equal(codexPlanFrom(null, Date.now()).status, 'unavailable');
});

test('Claude plan: windows from the SDK reading; any failure is "unavailable" with the reason; cached for 5 minutes', async () => {
  const h = harness();
  let calls = 0;
  const usage = new UsageService({ db: h.db, log: silentLog, clock: h.clock.read, codexFile: () => null, claudeUsage: async () => {
    calls += 1;
    return { subscription_type: 'pro', rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 48, resets_at: '2026-12-05T13:30:00Z' }, seven_day: { utilization: 7, resets_at: '2026-12-11T21:00:00Z' } } };
  } });
  const plan = await usage.claudePlan();
  assert.deepEqual([plan.status, plan.plan, plan.windows.map((window) => [window.label, window.percent])], ['ok', 'pro', [['Current session', 48], ['This week', 7]]]);
  await usage.claudePlan();
  assert.equal(calls, 1, 'cached');
  const broken = new UsageService({ db: h.db, log: silentLog, codexFile: () => null, claudeUsage: async () => { throw new Error('the Claude CLI didn\'t answer within 30 s'); } });
  assert.deepEqual([(await broken.claudePlan()).status, (await broken.claudePlan()).reason], ['unavailable', 'the Claude CLI didn\'t answer within 30 s']);
  assert.ok((h.db.prepare('SELECT COUNT(*) AS n FROM usage_snapshots').get() as { n: number }).n >= 2, 'readings are kept');
});

test('where it went: tokens per board from transcripts (each Claude message once; Codex totals as growth)', async () => {
  const w = world();
  const dir = tmp('transcripts-');
  const now = new Date(w.clock.now).toISOString();
  const old = new Date(w.clock.now - 40 * 86_400_000).toISOString();
  const claudeFile = path.join(dir, 'claude.jsonl');
  const usage = (input: number, output: number, cacheWrite = 0, cacheRead = 0) => ({ input_tokens: input, output_tokens: output, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead });
  fs.writeFileSync(claudeFile, [
    JSON.stringify({ type: 'assistant', timestamp: now, message: { id: 'm1', usage: usage(100, 50, 1000, 99_999) } }),
    JSON.stringify({ type: 'assistant', timestamp: now, message: { id: 'm1', usage: usage(100, 50, 1000, 99_999) } }),
    JSON.stringify({ type: 'assistant', timestamp: old, message: { id: 'm0', usage: usage(5000, 0) } }),
    JSON.stringify({ type: 'user', timestamp: now, message: { usage: usage(9, 9) } }),
  ].join('\n'));
  assert.equal([...claudeTokensByDay(claudeFile).values()].reduce((a, b) => a + b, 0), 1150 + 5000);
  const codexFile = path.join(dir, 'codex.jsonl');
  const total = (input: number, cached: number, output: number) => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
  fs.writeFileSync(codexFile, [
    JSON.stringify({ timestamp: now, ...total(1000, 400, 100) }),
    JSON.stringify({ timestamp: now, ...total(3000, 1400, 300) }),
  ].join('\n'));
  assert.equal([...codexTokensByDay(codexFile).values()].reduce((a, b) => a + b, 0), 1900);

  // A card worker on the "Site" board (Claude), a Codex chat.
  const board = w.boards.create({ name: 'Site', folder: tmp('repo-') });
  const card = w.boards.createCard(board.id, { title: 'X' }, 'user');
  const worker = await w.threads.start({ folder: board.folder, agent: 'claude', kind: 'worker', cardId: card.id, message: 'go' });
  const chat = await w.threads.start({ folder: tmp('chat-'), agent: 'codex', message: 'hi' });
  const service = new UsageService({ db: w.db, log: silentLog, clock: w.clock.read, codexFile: () => null, claudeUsage: async () => { throw new Error('off'); },
    transcripts: { claude: (id) => (id === worker.cloudcliSessionId ? claudeFile : null), codex: (id) => (id === chat.cloudcliSessionId ? codexFile : null) } });
  const week = service.whereItWent('week');
  assert.deepEqual(week.rows.map((row) => [row.label, row.claudeTokens, row.codexTokens, row.claudeShare, row.codexShare]), [
    ['Chats', 0, 1900, 0, 1], ['Site board', 1150, 0, 1, 0],
  ]);
  assert.equal(service.whereItWent('month').totals.claudeTokens, 1150, 'older than a month: left out');
});

// ── HTTP ─────────────────────────────────────────────────────────────────────

test('routes: Dot view, reminders, settings for Dot and Telegram, usage, accounts', async () => {
  const w = world();
  const usage = new UsageService({ db: w.db, log: silentLog, codexFile: () => null, claudeUsage: async () => { throw new Error('not here'); } });
  const app = await createHttpServer({
    config: { allowedOrigins: [ORIGIN], ownerTailscaleLogin: null, mcpToken: 'm'.repeat(40) },
    db: w.db, approvals: w.service, threads: w.threads, mcp: w.mcp, events: w.events, log: silentLog, health: () => ({ ok: true }), maxApprovalTimeoutMinutes: 90,
    dot: w.dot, usage, boards: w.boards, chats: w.chats,
    accounts: async () => ({ agents: [{ agent: 'codex', label: 'Codex', installed: true, version: '0.173.0', billedTo: 'ChatGPT plan', detail: null, known: true }] }),
  });
  const view = (await app.inject({ method: 'GET', url: '/api/dot' })).json() as DotView;
  assert.equal(view.sessionId, null);
  assert.match(view.statusLine, /No boards yet/);

  const at = new Date(w.clock.now + 3_600_000).toISOString();
  const created = await app.inject({ method: 'POST', url: '/api/schedules', headers: H, payload: { text: 'Water the plants', at, repeat: 'weekdays' } });
  assert.equal(created.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/schedules' })).json()[0].repeat, 'weekdays');
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/schedules/${created.json().id}`, headers: H })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/dot/morning-check', headers: H })).statusCode, 409, 'needs a Dot chat first');

  const patched = await app.inject({ method: 'PATCH', url: '/api/settings', headers: H, payload: {
    telegramEnabled: false, telegramDetail: 'minimal', dot: { quietStart: '23:00', quietEnd: '06:30', morningAt: '06:45', model: 'haiku' },
  } });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.deepEqual([patched.json().telegram.enabled, patched.json().telegram.detail, patched.json().dot.quietStart, patched.json().dot.morningAt, patched.json().dot.model],
    [false, 'minimal', '23:00', '06:45', 'haiku']);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/settings', headers: H, payload: { dot: { morningAt: '7am' } } })).statusCode, 409);

  const report = (await app.inject({ method: 'GET', url: '/api/usage?period=month' })).json() as UsageResponse;
  assert.equal(report.period, 'month');
  assert.deepEqual(report.plans.map((plan) => [plan.source, plan.status]), [['claude_plan', 'unavailable'], ['codex_plan', 'unavailable']]);
  assert.equal(report.apiSpend.status, 'not_connected');
  assert.equal((await app.inject({ method: 'GET', url: '/api/accounts' })).json().agents[0].version, '0.173.0');
  await app.close();
});

test('transcripts are found through CloudCLI\'s id mapping (its ids differ from the CLIs\')', async () => {
  const { default: Database } = await import('better-sqlite3');
  const dir = tmp('cloudcli-db-');
  const dbPath = path.join(dir, 'auth.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE sessions (session_id TEXT, provider TEXT, provider_session_id TEXT, jsonl_path TEXT)');
  const jsonl = path.join(dir, 'claude-native.jsonl');
  fs.writeFileSync(jsonl, '');
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('app-claude', 'claude', 'native-claude', jsonl);
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('app-codex', 'codex', 'native-codex', null);
  db.close();
  const asked: string[] = [];
  const { cloudcliTranscripts } = await import('../src/usage.js');
  const finder = cloudcliTranscripts(dbPath, { claude: (id) => { asked.push(`claude:${id}`); return null; }, codex: (id) => { asked.push(`codex:${id}`); return `/x/${id}.jsonl`; } });
  assert.equal(finder.claude('app-claude'), jsonl, 'CloudCLI\'s own jsonl_path first');
  assert.equal(finder.codex('app-codex'), '/x/native-codex.jsonl', 'then the provider\'s id');
  assert.equal(finder.claude('unknown'), null);
  assert.deepEqual(asked, ['codex:native-codex', 'claude:unknown']);
});

test('pre-allowed file tools become rules for the session\'s folder only (found live: a bare Write allowed writes anywhere)', async () => {
  const { scopedAllowlist } = await import('../src/session-options.js');
  assert.deepEqual(scopedAllowlist(['Read', 'Glob', 'Grep', 'LS', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'TodoWrite', 'WebFetch', 'Bash'], '/Users/me/My Projects/site/'),
    ['Read(//Users/me/My Projects/site/**)', 'Edit(//Users/me/My Projects/site/**)', 'TodoWrite', 'WebFetch']);
  assert.deepEqual(scopedAllowlist(['Write'], '/tmp/[draft]*'), ['Edit(//tmp/\\[draft\\]\\*/**)'], 'wildcards in a folder name match literally');
  assert.deepEqual(scopedAllowlist(['Read', 'Write', 'TodoWrite'], null), ['TodoWrite'], 'no folder: no file tool');
});

test('reminders: monthly comes back the same day next month, at the same local time; a missing day becomes the last day', async () => {
  const local = (y: number, m: number, d: number, hh = 10, mm = 0) => new Date(y, m, d, hh, mm).getTime();
  const w = world(local(2027, 0, 31, 9));
  w.dot.addReminder({ text: 'Merge CloudCLI upstream', at: iso(local(2027, 0, 31)), repeat: 'monthly' }, 'user');
  w.dot.addReminder({ text: 'Mid-month', at: iso(local(2027, 1, 15, 11)), repeat: 'monthly' }, 'user');
  const due = () => Object.fromEntries(w.dot.reminders().map((entry) => [entry.text, new Date(entry.dueAt)]));
  assert.equal(due()['Mid-month']!.getMonth(), 1);

  w.clock.now = local(2027, 0, 31, 10, 1);
  await w.dot.fireReminders();
  let next = due()['Merge CloudCLI upstream']!;
  assert.deepEqual([next.getMonth(), next.getDate(), next.getHours()], [1, 28, 10], 'January 31 → February 28 (no 31st)');

  w.clock.now = local(2027, 2, 15, 11, 1); // past both: the monthly one catches up to the next future date
  await w.dot.fireReminders();
  next = due()['Mid-month']!;
  assert.deepEqual([next.getMonth(), next.getDate(), next.getHours()], [3, 15, 11], 'the 15th, same local time across the DST change');
  assert.deepEqual([due()['Merge CloudCLI upstream']!.getMonth(), due()['Merge CloudCLI upstream']!.getDate()], [2, 28]);
});

// ── Plan usage failing (hardening task 6) ───────────────────────────────────

const goodReading = { subscription_type: 'pro', rate_limits_available: true, rate_limits: {
  five_hour: { utilization: 48, resets_at: '2026-12-05T13:30:00Z' }, seven_day: { utilization: 7, resets_at: '2026-12-11T21:00:00Z' } } };

/** What Usage, the Dot view and the HTTP route give back while the Claude reading fails with `reader`. */
async function withClaudeReader(reader: () => Promise<unknown>, claudeTimeoutMs = 2000) {
  const w = world();
  const usage = new UsageService({ db: w.db, log: silentLog, clock: w.clock.read, codexFile: () => null, claudeUsage: reader, claudeTimeoutMs,
    transcripts: { claude: () => null, codex: () => null } });
  const app = await createHttpServer({
    config: { allowedOrigins: [ORIGIN], ownerTailscaleLogin: null, mcpToken: 'm'.repeat(40) },
    db: w.db, approvals: w.service, threads: w.threads, mcp: w.mcp, events: w.events, log: silentLog, health: () => ({ ok: true }), maxApprovalTimeoutMinutes: 90,
    dot: w.dot, usage, boards: w.boards, chats: w.chats,
  });
  const started = Date.now();
  const response = await app.inject({ method: 'GET', url: '/api/usage?period=week' });
  const tookMs = Date.now() - started;
  const dot = await app.inject({ method: 'GET', url: '/api/dot' });
  await app.close();
  return { status: response.statusCode, body: response.json() as UsageResponse, raw: response.body, tookMs, dotStatus: dot.statusCode, usage };
}

function assertOnlyClaudeUnavailable(result: Awaited<ReturnType<typeof withClaudeReader>>, reason: RegExp) {
  assert.equal(result.status, 200, 'Usage still answers');
  const claude = result.body.plans.find((plan) => plan.source === 'claude_plan')!;
  assert.deepEqual([claude.status, claude.windows, claude.asOf], ['unavailable', [], null]);
  assert.match(claude.reason ?? '', reason);
  assert.equal(result.body.plans.find((plan) => plan.source === 'codex_plan')?.label, 'ChatGPT plan (Codex)', 'the Codex card is still there');
  assert.ok(Array.isArray(result.body.rows) && result.body.apiSpend.status === 'not_connected', 'where it went and API keys still render');
  assert.doesNotMatch(result.raw, /NaN|Infinity/, 'no broken numbers reach the page');
  assert.equal(result.dotStatus, 200, 'the Dot view (and its summary inputs) do not depend on plan usage');
}

test('Claude usage read fails with an error: Usage shows "unavailable" with the reason, everything else still answers', async () => {
  const result = await withClaudeReader(async () => { throw new Error('the Claude CLI exited with code 1'); });
  assertOnlyClaudeUnavailable(result, /exited with code 1/);
  const silent = await withClaudeReader(async () => { throw new Error(''); });
  assertOnlyClaudeUnavailable(silent, /failed without saying why/);
});

test('Claude usage read never answers: "unavailable" after the time limit, and simultaneous callers share one reading', async () => {
  let calls = 0;
  const result = await withClaudeReader(() => { calls += 1; return new Promise<never>(() => undefined); }, 300);
  assertOnlyClaudeUnavailable(result, /didn't answer within 300 ms/);
  assert.ok(result.tookMs < 2000, `answered in ${result.tookMs} ms`);
  assert.equal(calls, 1);

  // Two pages asking at once (forced refreshes) start one reading, not two.
  let slowCalls = 0;
  const h = harness();
  const usage = new UsageService({ db: h.db, log: silentLog, codexFile: () => null, claudeTimeoutMs: 300,
    claudeUsage: () => { slowCalls += 1; return new Promise((resolve) => setTimeout(() => resolve(goodReading), 50)); } });
  const [a, b] = await Promise.all([usage.claudePlan(true), usage.claudePlan(true)]);
  assert.deepEqual([a.status, b.status, slowCalls], ['ok', 'ok', 1]);
});

test('Claude usage read answers in an unexpected shape: "unavailable", never a broken bar', async () => {
  const shapes: unknown[] = [
    null,
    'usage: 48%',
    {},
    { ...goodReading, rate_limits_available: 'yes' },
    { ...goodReading, rate_limits: { five_hour: { utilization: 'high', resets_at: null } } },
    { ...goodReading, rate_limits: { five_hour: { utilization: Number.NaN, resets_at: null } } },
    { ...goodReading, rate_limits: { seven_day: { utilization: 7, resets_at: 1765400000 } } },
    { ...goodReading, rate_limits: [48, 7] },
  ];
  for (const shape of shapes) {
    const result = await withClaudeReader(async () => shape);
    assertOnlyClaudeUnavailable(result, /shape Agent Hub doesn.t recognise/);
  }
  // Extra or missing optional fields are fine: a new field doesn't break it, and a missing window is just not shown.
  const extra = await withClaudeReader(async () => ({ ...goodReading, extra_usage: { enabled: true }, rate_limits: { ...goodReading.rate_limits, seven_day: null, opus: {} } }));
  const claude = extra.body.plans.find((plan) => plan.source === 'claude_plan')!;
  assert.deepEqual([claude.status, claude.windows.map((window) => window.label)], ['ok', ['Current session']]);
});
