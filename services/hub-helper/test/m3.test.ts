import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';

import { ChatService, isLooseFolder, stripPreamble } from '../src/chats.js';
import type { ChatListResponse, ChatView, HubChange } from '../src/contract.js';
import { HandoffService } from '../src/handoffs.js';
import { createHttpServer } from '../src/http.js';
import { LiveSessions, MAX_TOOL_OUTPUT_CHARS, toChatMessage } from '../src/live.js';
import { McpEndpoint } from '../src/mcp.js';
import { ThreadService } from '../src/threads.js';
import { addHubSession, FakeCloudCli, harness, silentLog, type Harness } from './helpers.js';

const ORIGIN = 'http://127.0.0.1:3100';
const H = { 'x-hub': '1', origin: ORIGIN };

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

type World = Harness & { cloud: FakeCloudCli; threads: ThreadService; live: LiveSessions; chats: ChatService; handoffs: HandoffService; loose: string };

function world(): World {
  const h = harness();
  const cloud = new FakeCloudCli();
  const threads = new ThreadService(h.db, cloud, h.channel, `${ORIGIN}/mcp`, silentLog, h.clock.read);
  const live = new LiveSessions(h.channel);
  const loose = tempDir('hub-loose-');
  const chats = new ChatService({ db: h.db, rest: cloud, channel: h.channel, threads, live, events: h.events, log: silentLog, looseRoot: loose, clock: h.clock.read });
  const handoffs = new HandoffService({
    db: h.db, threads, channel: h.channel, live, events: h.events, log: silentLog, clock: h.clock.read,
    lastTextFromHistory: async (id) => (await cloud.messages(id, 20, 0)).messages.filter((m) => m.role === 'assistant').at(-1)?.content ?? null,
    guardIdle: (id, force) => chats.guardIdle(id, force),
    activeRow: (id) => chats.activeRow(id),
  });
  return { ...h, cloud, threads, live, chats, handoffs, loose };
}

async function app(w: World): Promise<FastifyInstance> {
  const mcp = new McpEndpoint({ db: w.db, approvals: w.service, threads: w.threads, notifier: w.notifier, events: w.events, clock: w.clock.read });
  return createHttpServer({
    config: { allowedOrigins: [ORIGIN], ownerTailscaleLogin: null, mcpToken: 'm'.repeat(40) },
    db: w.db, approvals: w.service, threads: w.threads, mcp, events: w.events, log: silentLog, health: () => ({ ok: true }), maxApprovalTimeoutMinutes: 90,
    chats: w.chats, handoffs: w.handoffs, live: w.live, watchSessions: (ids) => w.channel.subscribe(ids),
  });
}

/** Lets the channel listeners (handoff collection) run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

// ── The folder list ──────────────────────────────────────────────────────────

test('the chat list groups sessions by folder, tags repos and loose chats, and shows a thread once', async () => {
  const w = world();
  const repo = tempDir('hub-repo-');
  fs.mkdirSync(path.join(repo, '.git'));
  const plain = tempDir('hub-plain-');
  w.cloud.addSession('c1', { provider: 'claude', folder: repo, title: 'Fix the build', lastActivity: '2026-12-04T10:00:00Z' });
  w.cloud.addSession('x1', { provider: 'codex', folder: repo, title: 'Write tests', lastActivity: '2026-12-04T09:00:00Z' });
  w.cloud.addSession('c2', { provider: 'claude', folder: plain, title: 'Thumbnails', lastActivity: '2026-12-03T09:00:00Z' });
  w.cloud.addSession('o1', { provider: 'opencode', folder: plain, title: 'Not ours' });
  w.cloud.addSession('n1', { provider: 'codex', folder: null, title: 'Loose question', lastActivity: '2026-12-04T11:00:00Z' });
  w.cloud.addSession('l1', { provider: 'claude', folder: w.loose, title: 'Hub loose', lastActivity: '2026-12-01T09:00:00Z' });
  w.cloud.runningList = [{ sessionId: 'x1', provider: 'codex', startedAt: 0, lastSeq: 3 }];
  // c1 is a hub thread now, with an open inbox item.
  const { threadId } = addHubSession(w.db, { sessionId: 'c1', folder: repo });
  w.db.prepare("UPDATE threads SET kind = 'chat', title = 'Fix the build (hub)' WHERE id = ?").run(threadId);
  w.db.prepare(`INSERT INTO inbox_items (id, kind, category, thread_id, cloudcli_session_id, title, steps_json, status, created_at)
                VALUES ('i1', 'approval', 'code', ?, 'c1', 'Push?', '[]', 'open', '2026-12-04T10:00:00Z')`).run(threadId);

  const list = await w.chats.list();
  assert.deepEqual(list.folders.map((folder) => [folder.name, folder.kind, folder.chats.map((chat) => chat.title)]), [
    // The hub thread was just touched, so its folder is newest. No folder sorts by its newest chat like any other
    // (it used to go last): ahead of the plain folder here.
    [path.basename(repo), 'repo', ['Fix the build (hub)', 'Write tests']],
    ['No folder', 'loose', ['Loose question', 'Hub loose']],
    [path.basename(plain), 'folder', ['Thumbnails']],
  ]);
  const hub = list.folders[0]!.chats[0]!;
  assert.equal(hub.threadId, threadId);
  assert.equal(hub.needsYou, 1);
  assert.equal(list.folders[0]!.chats[1]!.running, true);

  // Pinned folders lead; A–Z orders folders and their chats by name.
  w.chats.pin(plain, true);
  assert.deepEqual((await w.chats.list()).folders.map((folder) => [folder.name, folder.pinned]),
    [[path.basename(plain), true], [path.basename(repo), false], ['No folder', false]]);
  w.chats.setSort('az');
  const az = await w.chats.list();
  assert.equal(az.sort, 'az');
  assert.deepEqual(az.folders.map((folder) => folder.name), [path.basename(plain), ...[path.basename(repo), 'No folder'].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }))]);
  assert.deepEqual(az.folders.find((folder) => folder.kind === 'loose')!.chats.map((chat) => chat.title), ['Hub loose', 'Loose question']);
  w.chats.pin(plain, false);
  w.chats.pin(null, true);
  assert.equal((await w.chats.list()).folders[0]!.name, 'No folder');
  w.chats.pin(null, false);
  w.chats.setSort('recent');

  // A hub chat archived in CloudCLI (gone from its list) is hidden, unless it's brand new.
  const archived = addHubSession(w.db, { sessionId: 'gone-1', folder: plain });
  w.db.prepare("UPDATE threads SET kind = 'chat', title = 'Archived one', updated_at = ? WHERE id = ?").run(new Date(w.clock.now - 3_600_000).toISOString(), archived.threadId);
  const fresh = addHubSession(w.db, { sessionId: 'new-1', folder: plain });
  w.db.prepare("UPDATE threads SET kind = 'chat', title = 'Just started', updated_at = ? WHERE id = ?").run(new Date(w.clock.now).toISOString(), fresh.threadId);
  const titles = (await w.chats.list()).folders.flatMap((folder) => folder.chats.map((chat) => chat.title));
  assert.ok(!titles.includes('Archived one'));
  assert.ok(titles.includes('Just started'));
  w.db.prepare('DELETE FROM thread_sessions WHERE thread_id IN (?, ?)').run(archived.threadId, fresh.threadId);
  w.db.prepare('DELETE FROM threads WHERE id IN (?, ?)').run(archived.threadId, fresh.threadId);

  // Search matches titles and folders.
  assert.deepEqual((await w.chats.list('thumb')).folders.map((folder) => folder.name), [path.basename(plain)]);

  // Import roots narrow what's imported; hub threads always stay.
  w.db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('chats.import_roots', ?, '')").run(JSON.stringify([plain]));
  const narrowed = await w.chats.list();
  assert.deepEqual(narrowed.folders.map((folder) => folder.chats.map((chat) => chat.title)), [['Fix the build (hub)'], ['Thumbnails']]);
  assert.deepEqual(narrowed.importRoots, [plain]);
});

test('Codex app scratch folders count as loose', () => {
  assert.equal(isLooseFolder(path.join(os.homedir(), 'Documents', 'Codex', '2026-11-29', 'new-chat'), '/x/loose'), true);
  assert.equal(isLooseFolder('/x/loose/2026-12-04-hello', '/x/loose'), true);
  assert.equal(isLooseFolder('/x/project', '/x/loose'), false);
});

test('the catalog offers only gated modes and says which plan pays, or that it can\'t tell', async () => {
  const w = world();
  const catalog = await w.chats.catalog();
  const claude = catalog.agents.find((agent) => agent.agent === 'claude')!;
  const codex = catalog.agents.find((agent) => agent.agent === 'codex')!;
  assert.deepEqual(claude.permissionModes.map((mode) => mode.value), ['default', 'acceptEdits', 'hub_auto', 'auto', 'plan']);
  assert.deepEqual(codex.permissionModes.map((mode) => mode.value), ['acceptEdits']);
  assert.deepEqual(claude.models.map((model) => [model.value, model.efforts, model.defaultEffort]), [['sonnet', ['low', 'high'], 'high'], ['haiku', ['low'], 'low']]);
  assert.equal(claude.supportsClearContext, true);
  assert.equal(codex.supportsClearContext, false);
  assert.equal(claude.billedTo.known, false);
  assert.match(claude.billedTo.detail ?? '', /couldn't confirm/);
  assert.deepEqual(codex.billedTo, { label: 'ChatGPT plan', detail: 'me@example.com', known: true });
});

// ── One chat ─────────────────────────────────────────────────────────────────

test('a bare session opens without becoming a thread; its first send adopts it and carries the preamble once', async () => {
  const w = world();
  const folder = tempDir('hub-chat-');
  w.cloud.addSession('c1', { provider: 'claude', folder, title: 'Old chat', mode: 'bypassPermissions' });
  w.cloud.say('c1', 'user', 'Hello');
  w.cloud.say('c1', 'assistant', 'Hi there');

  const view = await w.chats.view('c1');
  assert.equal(view.thread, null);
  assert.equal(view.selection.permissionMode, 'default', 'an ungated mode is never carried over');
  assert.equal((w.db.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number }).n, 0);
  assert.equal(fs.existsSync(path.join(folder, '.mcp.json')), false, 'opening writes nothing');

  await w.chats.send('c1', { content: 'Next step?', attachments: [{ path: '/assets/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 3 }], force: false });
  const first = w.channel.messages.at(-1)!;
  assert.match(first.content, /^You are running in an Agent Hub session\.\nYour hub_ref is hub_[0-9a-f]{24}\./);
  assert.ok(first.content.endsWith('\n\nNext step?'));
  assert.equal(first.options.permissionMode, 'default');
  assert.equal(first.options.enforcePermissionMode, true);
  assert.deepEqual(first.options.attachments, [{ path: '/assets/a.txt', name: 'a.txt', mimeType: 'text/plain', size: 3 }]);
  assert.ok(fs.existsSync(path.join(folder, '.mcp.json')), 'Claude gets the hub tools');

  await w.chats.send('c1', { content: 'And then?', attachments: [], force: false });
  assert.equal(w.channel.messages.at(-1)!.content, 'And then?');

  const adopted = await w.chats.view('c1');
  assert.ok(adopted.thread);
  assert.equal(adopted.thread.sessions.length, 1);
  assert.equal(adopted.title, 'Old chat');
});

test('history hides the hub preamble and cuts very long tool output', async () => {
  const w = world();
  w.cloud.addSession('c1', { provider: 'claude', folder: tempDir('hub-h-') });
  w.cloud.say('c1', 'user', 'You are running in an Agent Hub session.\nYour hub_ref is hub_x.\nGated actions…\n\nThe real question');
  w.cloud.sessions.get('c1')!.messages.push({ id: 't1', sessionId: 'c1', timestamp: '2026-12-04T10:00:00Z', provider: 'claude', kind: 'tool_use',
    toolName: 'Bash', toolInput: { command: 'cat big' }, toolResult: { content: 'x'.repeat(MAX_TOOL_OUTPUT_CHARS + 500), isError: false } });
  const history = await w.chats.history('c1', 50, 0);
  assert.equal(history.messages[0]!.content, 'The real question');
  assert.match(history.messages[1]!.toolResult!.content!, /500 more characters not shown$/);
  assert.equal(stripPreamble('plain text'), 'plain text');
});

test('sending waits for the agent: busy is refused, background work needs a confirm', async () => {
  const w = world();
  w.cloud.addSession('c1', { provider: 'claude', folder: tempDir('hub-g-') });
  w.cloud.runningList = [{ sessionId: 'c1', provider: 'claude', startedAt: 0, lastSeq: 1 }];
  await assert.rejects(w.chats.send('c1', { content: 'hi', attachments: [], force: false }), (error: Error & { code?: string }) => error.code === 'BUSY');
  w.cloud.runningList = [{ sessionId: 'c1', provider: 'claude', startedAt: 0, lastSeq: 1, background: true }];
  await assert.rejects(w.chats.send('c1', { content: 'hi', attachments: [], force: false }), (error: Error & { code?: string }) => error.code === 'BACKGROUND_WORK');
  await w.chats.send('c1', { content: 'hi', attachments: [], force: true });
  assert.equal(w.channel.messages.length, 1);

  // Just completed here, still listed by CloudCLI for a moment: the send waits instead of failing.
  w.cloud.runningList = [{ sessionId: 'c1', provider: 'claude', startedAt: 0, lastSeq: 1 }];
  w.live.onEvent({ kind: 'complete', sessionId: 'c1', seq: 2, timestamp: new Date().toISOString() });
  setTimeout(() => { w.cloud.runningList = []; }, 500);
  await w.chats.send('c1', { content: 'right after', attachments: [], force: false });
  assert.equal(w.channel.messages.at(-1)!.content, 'right after');
});

test('a folder with its own .mcp.json still gets a chat, without the hub tools; workers there are still refused', async () => {
  const w = world();
  const folder = tempDir('hub-mcp-');
  fs.writeFileSync(path.join(folder, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
  const started = await w.chats.start({ folder, agent: 'claude', message: 'Look around' });
  const view = await w.chats.view(started.cloudcliSessionId);
  assert.equal(view.thread?.sessions[0]?.hubTools, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, '.mcp.json'), 'utf8')).mcpServers.mine.command, 'x', 'untouched');
  await assert.rejects(w.threads.start({ folder, agent: 'claude', message: 'work', kind: 'worker' }), /won't edit it/);
});

test('modes the hub doesn\'t offer are refused, for new chats and for selection changes', async () => {
  const w = world();
  const folder = tempDir('hub-m-');
  await assert.rejects(w.chats.start({ folder, agent: 'codex', message: 'x', permissionMode: 'default' }), /isn't a mode the hub offers/);
  await assert.rejects(w.chats.start({ folder, agent: 'claude', message: 'x', permissionMode: 'bypassPermissions' }), /isn't a mode/);
  const started = await w.chats.start({ folder, agent: 'claude', message: 'x', model: 'haiku', effort: 'low', permissionMode: 'plan' });
  assert.equal(w.channel.messages.at(-1)!.options.permissionMode, 'plan');
  assert.throws(() => w.chats.setSelection(started.cloudcliSessionId, { model: 'sonnet', effort: 'high', permissionMode: 'bypassPermissions' }), /isn't a mode/);
  assert.deepEqual(w.chats.setSelection(started.cloudcliSessionId, { model: 'sonnet', effort: 'high', permissionMode: 'acceptEdits' }),
    { model: 'sonnet', effort: 'high', permissionMode: 'acceptEdits' });
  await w.chats.send(started.cloudcliSessionId, { content: 'go', attachments: [], force: false });
  assert.deepEqual([w.channel.messages.at(-1)!.options.model, w.channel.messages.at(-1)!.options.effort, w.channel.messages.at(-1)!.options.permissionMode],
    ['sonnet', 'high', 'acceptEdits']);
});

test('a chat with no folder gets its own folder under the hub', async () => {
  const w = world();
  const started = await w.chats.start({ folder: null, agent: 'codex', message: 'What is a monad, really?' });
  const created = w.cloud.created.at(-1)!;
  assert.ok(created.projectPath.startsWith(w.loose + path.sep));
  assert.match(path.basename(created.projectPath), /^\d{4}-\d{2}-\d{2}-what-is-a-monad$/);
  assert.equal((await w.chats.view(started.cloudcliSessionId)).folderName, path.basename(created.projectPath));
  const list = await w.chats.list();
  assert.equal(list.folders.at(-1)!.kind, 'loose');
});

test('stop, clear context, scheduling and uploads go to CloudCLI', async () => {
  const w = world();
  const folder = tempDir('hub-s-');
  w.cloud.addSession('c1', { provider: 'claude', folder });
  w.cloud.addSession('x1', { provider: 'codex', folder });
  w.chats.stop('c1');
  assert.deepEqual(w.channel.framesOfType('chat.abort'), [{ type: 'chat.abort', sessionId: 'c1' }]);
  await w.chats.clearContext('c1');
  assert.deepEqual(w.cloud.cleared, ['c1']);
  await assert.rejects(w.chats.clearContext('x1'), /Only Claude Code/);

  await assert.rejects(w.chats.schedule('c1', { content: 'later', at: new Date(w.clock.now - 1000).toISOString() }), /in the future/);
  const at = new Date(w.clock.now + 3_600_000).toISOString();
  const scheduled = await w.chats.schedule('c1', { content: 'Run the tests again', at });
  assert.equal(scheduled.content, 'Run the tests again');
  const stored = w.cloud.scheduled[0]!;
  assert.match(stored.content, /^You are running in an Agent Hub session/, 'the first hub message carries the preamble');
  assert.equal((stored.options as Record<string, unknown>).enforcePermissionMode, true);
  const view = await w.chats.view('c1');
  assert.deepEqual(view.scheduled.map((entry) => entry.content), ['Run the tests again']);
  await w.chats.cancelScheduled(scheduled.id);
  assert.deepEqual((await w.chats.view('c1')).scheduled, []);

  const uploaded = await w.chats.upload('../../etc/notes.txt', 'text/plain', Buffer.from('hello'));
  assert.deepEqual(uploaded, { path: '/assets/notes.txt', name: 'notes.txt', mimeType: 'text/plain', size: 5 });
});

// ── Handoffs ─────────────────────────────────────────────────────────────────

test('switching agent: summary, edit, new linked session, then switching back resumes the first one', async () => {
  const w = world();
  const folder = tempDir('hub-hand-');
  const started = await w.chats.start({ folder, agent: 'claude', message: 'Add an audio player', title: 'Audio player' });
  const claudeId = started.cloudcliSessionId;

  // Same agent: no handoff.
  await assert.rejects(w.handoffs.start(claudeId, { toAgent: 'claude', model: null, effort: null, permissionMode: 'default' }), /already on Claude Code/);

  const drafting = await w.handoffs.start(claudeId, { toAgent: 'codex', model: 'gpt-6-sol', effort: 'high', permissionMode: 'acceptEdits' });
  assert.equal(drafting.status, 'drafting');
  assert.equal(drafting.direction, 'forward');
  assert.match(w.channel.messages.at(-1)!.content, /^\[Agent Hub handoff\] The user is moving this conversation to Codex/);
  await assert.rejects(w.chats.send(claudeId, { content: 'wait', attachments: [], force: false }), (error: Error & { code?: string }) => error.code === 'HANDOFF_PENDING');

  // The summary run: its last text block is the summary.
  w.live.onEvent({ kind: 'text', sessionId: claudeId, seq: 1, role: 'assistant', content: 'Goal: audio player\nDecided: peaks\nBranch: none\nOpen questions: none\nFiles: player.tsx' });
  w.channel.emit('event', { kind: 'complete', sessionId: claudeId, seq: 2 });
  w.live.onEvent({ kind: 'complete', sessionId: claudeId, seq: 2 });
  await settle();
  const ready = w.handoffs.view(drafting.id);
  assert.equal(ready.status, 'ready');
  assert.match(ready.summary, /^Goal: audio player/);

  const edited = w.handoffs.edit(drafting.id, `${ready.summary}\nNote: keep it small`);
  assert.equal(edited.editedByUser, true);

  const sent = await w.handoffs.send(drafting.id);
  const codexId = sent.sessionId;
  assert.notEqual(codexId, claudeId);
  assert.deepEqual(w.cloud.created.at(-1), { provider: 'codex', projectPath: folder, initialMessage: 'Audio player', model: 'gpt-6-sol', effort: 'high', permissionMode: 'acceptEdits' });
  const forward = w.channel.messages.at(-1)!;
  assert.equal(forward.sessionId, codexId);
  assert.match(forward.content, /^You are running in an Agent Hub session\./, 'the new session gets its hub_ref');
  assert.match(forward.content, /conversation the user had with Claude Code in this folder/);
  assert.match(forward.content, /Note: keep it small/);
  assert.equal(forward.options.model, 'gpt-6-sol');

  const view = await w.chats.view(claudeId);
  assert.equal(view.agent, 'codex');
  assert.equal(view.thread?.activeSessionId, codexId);
  assert.deepEqual(view.thread?.sessions.map((session) => [session.ordinal, session.agent]), [[1, 'claude'], [2, 'codex']]);
  assert.equal(view.thread?.handoffs[0]?.status, 'sent');
  await assert.rejects(w.chats.send(claudeId, { content: 'hi', attachments: [], force: false }), (error: Error & { code?: string }) => error.code === 'NOT_ACTIVE');

  // Back to Claude: the same CloudCLI session resumes.
  const back = await w.handoffs.start(codexId, { toAgent: 'claude', model: 'sonnet', effort: 'high', permissionMode: 'acceptEdits' });
  assert.equal(back.direction, 'return');
  assert.match(w.channel.messages.at(-1)!.content, /switching this conversation back to Claude Code/);
  w.cloud.say(codexId, 'assistant', 'Goal: same\nDecided: built it\nBranch: main\nOpen questions: none\nFiles: player.tsx');
  w.channel.emit('event', { kind: 'complete', sessionId: codexId, seq: 4 });
  await settle();
  assert.equal(w.handoffs.view(back.id).status, 'ready', 'falls back to history when the live run had no text');
  const created = w.cloud.created.length;
  const returned = await w.handoffs.send(back.id);
  assert.equal(returned.sessionId, claudeId);
  assert.equal(w.cloud.created.length, created, 'no new session');
  const resume = w.channel.messages.at(-1)!;
  assert.equal(resume.sessionId, claudeId);
  assert.match(resume.content, /^\[Agent Hub handoff\] You're back in this conversation\. Meanwhile Codex worked on it/);
  assert.equal(resume.options.permissionMode, 'acceptEdits');
  assert.equal(resume.options.model, 'sonnet');
  assert.equal((await w.chats.view(codexId)).thread?.activeSessionId, claudeId);
});

test('a stopped summary fails, can be written by hand, and a stale one can\'t be sent', async () => {
  const w = world();
  const started = await w.chats.start({ folder: tempDir('hub-hf-'), agent: 'codex', message: 'Build it' });
  const handoff = await w.handoffs.start(started.cloudcliSessionId, { toAgent: 'claude', model: null, effort: null, permissionMode: 'default' });
  w.channel.emit('event', { kind: 'complete', sessionId: started.cloudcliSessionId, aborted: true });
  await settle();
  const failed = w.handoffs.view(handoff.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error ?? '', /stopped/);
  assert.equal(w.handoffs.edit(handoff.id, 'Goal: build it\nDecided: nothing yet').status, 'ready');
  assert.equal(w.handoffs.discard(handoff.id).status, 'discarded');
  await assert.rejects(w.handoffs.send(handoff.id), /discarded/);

  // A restart while drafting fails the handoff instead of leaving it hanging.
  const again = await w.handoffs.start(started.cloudcliSessionId, { toAgent: 'claude', model: null, effort: null, permissionMode: 'default' });
  w.handoffs.recover();
  assert.equal(w.handoffs.view(again.id).status, 'failed');
});

// ── Live events ──────────────────────────────────────────────────────────────

test('live runs are buffered for late viewers and reset when the next run starts', () => {
  const w = world();
  w.live.onEvent({ kind: 'tool_use', sessionId: 's', seq: 1, toolName: 'Bash', toolInput: { command: 'ls' } });
  w.live.onEvent({ kind: 'text', sessionId: 's', seq: 2, role: 'assistant', content: 'Done.' });
  w.live.onEvent({ kind: 'chat_subscribed', sessionId: 's' });
  assert.equal(w.live.isRunning('s'), true);
  assert.deepEqual(w.live.replay('s').map((event) => event.kind), ['tool_use', 'text']);
  w.live.onEvent({ kind: 'complete', sessionId: 's', seq: 3, success: true });
  assert.equal(w.live.isRunning('s'), false);
  assert.equal(w.live.lastAssistantText('s'), 'Done.');
  w.live.onEvent({ kind: 'error', sessionId: 's', error: 'bad model' });
  w.live.onEvent({ kind: 'status', sessionId: 's', tokenBudget: { used: 5, total: 10 } });
  assert.deepEqual(w.live.replay('s').map((event) => event.kind), ['tool_use', 'text', 'complete', 'error', 'status'], 'trailing events belong to that run');
  assert.equal(w.live.isRunning('s'), false, 'a status after complete is not a new run (Codex sends one)');
  w.live.onEvent({ kind: 'text', sessionId: 's', seq: 1, role: 'assistant', content: 'Next run' });
  assert.deepEqual(w.live.replay('s').map((event) => event.content), ['Next run']);

  const converted = toChatMessage({ kind: 'status', sessionId: 's', tokenBudget: { used: 10, total: 100 }, secret: 'dropped' }, 'id');
  assert.deepEqual(converted.tokenBudget, { used: 10, total: 100 });
  assert.equal((converted as Record<string, unknown>).secret, undefined);
});

// ── HTTP ─────────────────────────────────────────────────────────────────────

test('chat routes: list, view, history, send with codes, selection, attachments and handoffs', async () => {
  const w = world();
  const folder = tempDir('hub-http-');
  w.cloud.addSession('c1', { provider: 'claude', folder, title: 'Chat one' });
  w.cloud.say('c1', 'user', 'Hi');
  const server = await app(w);

  const list = (await server.inject({ method: 'GET', url: '/api/chats?q=one' })).json() as ChatListResponse;
  assert.equal(list.folders[0]?.chats[0]?.sessionId, 'c1');
  const view = (await server.inject({ method: 'GET', url: '/api/chats/c1' })).json() as ChatView;
  assert.equal(view.title, 'Chat one');
  assert.equal((await server.inject({ method: 'GET', url: '/api/chats/nope' })).statusCode, 404);
  assert.equal((await server.inject({ method: 'GET', url: '/api/chats/c1/messages?limit=10' })).json().messages[0].content, 'Hi');
  assert.equal((await server.inject({ method: 'GET', url: '/api/chats/catalog' })).json().agents.length, 2);

  assert.equal((await server.inject({ method: 'POST', url: '/api/chats/c1/messages', payload: { content: 'x' } })).statusCode, 403, 'X-Hub required');
  assert.equal((await server.inject({ method: 'POST', url: '/api/chats/c1/messages', headers: H, payload: { content: '  ' } })).statusCode, 400);
  w.cloud.runningList = [{ sessionId: 'c1', provider: 'claude', startedAt: 0, lastSeq: 1, background: true }];
  const blocked = await server.inject({ method: 'POST', url: '/api/chats/c1/messages', headers: H, payload: { content: 'go' } });
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error.code, 'BACKGROUND_WORK');
  assert.equal((await server.inject({ method: 'POST', url: '/api/chats/c1/messages', headers: H, payload: { content: 'go', force: true } })).statusCode, 200);
  w.cloud.runningList = [];

  const selection = await server.inject({ method: 'PUT', url: '/api/chats/c1/selection', headers: H, payload: { model: 'haiku', effort: 'low', permissionMode: 'plan' } });
  assert.deepEqual(selection.json(), { model: 'haiku', effort: 'low', permissionMode: 'plan' });

  const upload = await server.inject({
    method: 'POST', url: '/api/attachments', headers: { ...H, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent('my notes.txt'), 'x-file-type': 'text/plain' },
    payload: Buffer.from('notes'),
  });
  assert.deepEqual(upload.json(), { path: '/assets/my notes.txt', name: 'my notes.txt', mimeType: 'text/plain', size: 5 });
  const tooBig = await server.inject({ method: 'POST', url: '/api/attachments', headers: { ...H, 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(10 * 1024 * 1024 + 1) });
  assert.equal(tooBig.statusCode, 413);

  const handoff = await server.inject({ method: 'POST', url: '/api/chats/c1/handoffs', headers: H, payload: { toAgent: 'codex', model: null, effort: null, permissionMode: 'acceptEdits' } });
  assert.equal(handoff.json().status, 'drafting');
  const id = handoff.json().id as string;
  assert.equal((await server.inject({ method: 'POST', url: `/api/handoffs/${id}/send`, headers: H })).statusCode, 409, 'not ready yet');
  assert.equal((await server.inject({ method: 'POST', url: `/api/handoffs/${id}/discard`, headers: H })).json().status, 'discarded');

  // Scheduling, and cancelling with a bare DELETE (no body, no content type), as the UI sends it.
  const at = new Date(Date.now() + 3_600_000).toISOString();
  const scheduled = await server.inject({ method: 'POST', url: '/api/chats/c1/scheduled', headers: H, payload: { content: 'later', at } });
  assert.equal(scheduled.statusCode, 200);
  const cancel = await server.inject({ method: 'DELETE', url: `/api/chats/scheduled/${scheduled.json().id}`, headers: H });
  assert.equal(cancel.statusCode, 200);
  assert.equal(w.cloud.scheduled[0]?.status, 'cancelled');

  const created = await server.inject({ method: 'POST', url: '/api/chats', headers: H, payload: { folder, agent: 'codex', message: 'New one' } });
  assert.equal(created.statusCode, 200);
  assert.ok(created.json().cloudcliSessionId);
  const missing = await server.inject({ method: 'POST', url: '/api/chats', headers: H, payload: { folder: '/no/such/folder', agent: 'codex', message: 'x' } });
  assert.equal(missing.statusCode, 409);
  await server.close();
});

test('settings: import roots must be real folders, ~ expands, and the list follows', async () => {
  const w = world();
  const root = tempDir('hub-root-');
  const server = await app(w);
  const patch = (roots: string[]) => server.inject({ method: 'PATCH', url: '/api/settings', headers: H, payload: { chatImportRoots: roots } });
  assert.equal((await patch(['relative/path'])).statusCode, 400);
  assert.equal((await patch(['/no/such/folder'])).statusCode, 400);
  const saved = await patch([root, root, '~']);
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json().chatImportRoots, [root, fs.realpathSync(os.homedir())]);
  assert.deepEqual((await w.chats.list()).importRoots, [root, fs.realpathSync(os.homedir())]);
  await server.close();
});

test('the events socket sends live events only for watched sessions, with the run so far', async () => {
  const w = world();
  const subscribed: string[][] = [];
  const mcp = new McpEndpoint({ db: w.db, approvals: w.service, threads: w.threads, notifier: w.notifier, events: w.events });
  const server2 = await createHttpServer({
    config: { allowedOrigins: [ORIGIN], ownerTailscaleLogin: null, mcpToken: 'm'.repeat(40) },
    db: w.db, approvals: w.service, threads: w.threads, mcp, events: w.events, log: silentLog, health: () => ({ ok: true }), maxApprovalTimeoutMinutes: 90,
    chats: w.chats, handoffs: w.handoffs, live: w.live, watchSessions: (ids) => subscribed.push(ids),
  });
  w.live.onEvent({ kind: 'tool_use', sessionId: 'watched', seq: 1, toolName: 'Bash' });

  await server2.listen({ host: '127.0.0.1', port: 0 });
  const { port } = server2.server.address() as { port: number };
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`);
  const frames: HubChange[] = [];
  socket.on('message', (raw: Buffer) => frames.push(JSON.parse(raw.toString()) as HubChange));
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  socket.send(JSON.stringify({ type: 'watch', sessionIds: ['watched'] }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  w.live.onEvent({ kind: 'text', sessionId: 'watched', seq: 2, role: 'assistant', content: 'live!' });
  w.live.onEvent({ kind: 'text', sessionId: 'other', seq: 1, role: 'assistant', content: 'not for you' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  socket.terminate();
  await server2.close();

  assert.deepEqual(subscribed, [['watched']]);
  assert.equal(frames[0]?.type, 'hello');
  const live = frames.filter((frame): frame is Extract<HubChange, { type: 'session.event' }> => frame.type === 'session.event');
  assert.deepEqual(live.map((frame) => [frame.sessionId, frame.event.kind, frame.event.content ?? null]), [['watched', 'tool_use', null], ['watched', 'text', 'live!']]);
});
