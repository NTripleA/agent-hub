import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { FastifyRequest } from 'fastify';

import { ChatImages } from '../src/chat-images.js';
import { ChatService } from '../src/chats.js';
import { via } from '../src/http.js';
import { LiveSessions } from '../src/live.js';
import { HUB_AUTO, listRules, storedRules } from '../src/rules.js';
import { hubSendOptions } from '../src/session-options.js';
import { ThreadService } from '../src/threads.js';
import { addHubSession, FakeCloudCli, harness, prompt, silentLog } from './helpers.js';

const MIN = 60_000;
const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rules-')));
const bash = (command: string) => ({ command });

function chatSession(h: ReturnType<typeof harness>, sessionId: string, mode = 'default') {
  const ids = addHubSession(h.db, { sessionId, folder });
  h.db.prepare("UPDATE threads SET kind = 'chat' WHERE id = ?").run(ids.threadId);
  h.db.prepare('UPDATE thread_sessions SET permission_mode = ? WHERE id = ?').run(mode, ids.threadSessionId);
  return ids;
}

const answers = (h: ReturnType<typeof harness>) => h.channel.framesOfType('chat.permission-response');
const approvalCount = (h: ReturnType<typeof harness>) => (h.db.prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n;

test('"Always allow in this chat" remembers the commands; the next matching prompt is answered by the hub, other chats still ask', async () => {
  const h = harness({ folder });
  chatSession(h, 's1');
  chatSession(h, 's2');
  await h.emit(prompt('s1', 'r1', bash('git diff --stat | grep src'), h.clock.now));
  const [first] = h.db.prepare('SELECT * FROM approvals').all() as Array<{ id: string }>;
  h.service.answerLive(first!.id, true, null, 'desktop', 'thread');
  assert.deepEqual(storedRules(h.db, 'thread-s1'), ['Bash(git diff:*)', 'Bash(grep:*)']);
  assert.deepEqual(storedRules(h.db, 'thread-s2'), []);

  await h.emit(prompt('s1', 'r2', bash('git diff HEAD~1 | grep -n x'), h.clock.now));
  assert.equal(approvalCount(h), 1, 'no new approval: the hub answered');
  assert.deepEqual(answers(h).at(-1), { type: 'chat.permission-response', requestId: 'r2', allow: true });
  await h.emit(prompt('s2', 'r3', bash('git diff'), h.clock.now));
  assert.equal(approvalCount(h), 2, 'another chat still asks');
  // The rules also go to Claude with every message, so it doesn't ask at all.
  const options = hubSendOptions('claude', 'default', [], folder, storedRules(h.db, 'thread-s1')) as { toolsSettings: { allowedTools: string[] } };
  assert.ok(options.toolsSettings.allowedTools.includes('Bash(git diff:*)'));
});

test('"Always allow" applies in every hub chat, answers prompts already waiting, and is refused for gated commands', async () => {
  const h = harness({ folder });
  chatSession(h, 's1');
  chatSession(h, 's2');
  await h.emit(prompt('s1', 'r1', bash('npm test'), h.clock.now));
  await h.emit(prompt('s2', 'r2', bash('npm test -- --watch=false'), h.clock.now));
  const rows = h.db.prepare('SELECT * FROM approvals ORDER BY received_at, rowid').all() as Array<{ id: string; status: string }>;
  h.service.answerLive(rows[0]!.id, true, null, 'phone', 'global');
  assert.deepEqual(listRules(h.db).map((rule) => [rule.scope, rule.rule]), [['global', 'Bash(npm test:*)']]);
  const second = h.db.prepare('SELECT status, decision FROM approvals WHERE id = ?').get(rows[1]!.id) as { status: string; decision: string };
  assert.deepEqual(second, { status: 'done', decision: 'allow' }, 'the waiting one in the other chat was answered too');

  await h.emit(prompt('s1', 'r3', bash('git push origin main'), h.clock.now));
  const push = h.db.prepare("SELECT id FROM approvals WHERE cloudcli_request_id = 'r3'").get() as { id: string };
  assert.throws(() => h.service.answerLive(push.id, true, null, 'desktop', 'global'), /always ask/);
  assert.equal((h.db.prepare("SELECT status FROM approvals WHERE id = ?").get(push.id) as { status: string }).status, 'live', 'still waiting for you');
});

test('"Auto · hub checks": everyday work is allowed by the hub; pushes, installs and outside writes come to you', async () => {
  const h = harness({ folder });
  chatSession(h, 's1', HUB_AUTO);
  await h.emit(prompt('s1', 'r1', bash('npm test && git commit -am wip'), h.clock.now));
  await h.emit(prompt('s1', 'r2', { file_path: path.join(folder, 'src/a.ts') }, h.clock.now, 'Edit'));
  assert.equal(approvalCount(h), 0);
  assert.equal(answers(h).length, 2);
  await h.emit(prompt('s1', 'r3', bash('git push'), h.clock.now));
  await h.emit(prompt('s1', 'r4', bash('npm install left-pad'), h.clock.now));
  await h.emit(prompt('s1', 'r5', { file_path: '/etc/hosts' }, h.clock.now, 'Write'));
  assert.equal(approvalCount(h), 3);
  // CloudCLI runs the session as `default`, so the prompts reach the hub.
  assert.equal((hubSendOptions('claude', HUB_AUTO) as { permissionMode: string }).permissionMode, 'default');
});

test('Telegram waits 5 minutes, and holds the ping while you have the hub open', async () => {
  let active = 0;
  const h = harness({ folder, lastActiveAt: () => active });
  chatSession(h, 's1');
  await h.emit(prompt('s1', 'r1', bash('rm -rf /tmp/x'), h.clock.now));
  h.clock.advance(6 * MIN);
  active = h.clock.now - 20_000; // looking at the hub 20 s ago
  await h.service.sweep();
  assert.equal(h.notifier.pings.length, 0, 'you were there');
  h.clock.advance(2 * MIN);
  await h.service.sweep();
  assert.equal(h.notifier.pings.length, 1, 'you left: one ping');
  // Answered before 5 minutes: never pinged.
  await h.emit(prompt('s1', 'r2', bash('rm -rf /tmp/y'), h.clock.now));
  const second = h.db.prepare("SELECT id FROM approvals WHERE cloudcli_request_id = 'r2'").get() as { id: string };
  h.clock.advance(2 * MIN);
  h.service.answerLive(second.id, true, null, 'desktop');
  h.clock.advance(10 * MIN);
  await h.service.sweep();
  assert.equal(h.notifier.pings.length, 1);
});

test('"from phone" or "from the desktop" comes from the browser, not from arriving through Tailscale', () => {
  const request = (agent: string, tailscale = true) => ({ headers: { 'user-agent': agent, ...(tailscale ? { 'tailscale-user-login': 'me@example.com' } : {}) } }) as unknown as FastifyRequest;
  assert.equal(via(request('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15')), 'desktop');
  assert.equal(via(request('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1')), 'phone');
  assert.equal(via(request('Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari/537.36', false)), 'phone');
});

function chatWorld() {
  const h = harness({ folder });
  const cloud = new FakeCloudCli();
  const threads = new ThreadService(h.db, cloud, h.channel, 'http://127.0.0.1:3100/mcp', silentLog, h.clock.read);
  const live = new LiveSessions(h.channel);
  const images = new ChatImages();
  const chats = new ChatService({ db: h.db, rest: cloud, channel: h.channel, threads, live, events: h.events, log: silentLog, looseRoot: folder, images, clock: h.clock.read });
  return { ...h, cloud, threads, live, chats };
}

async function runningChat(w: ReturnType<typeof chatWorld>, sessionId: string, provider: 'claude' | 'codex') {
  w.cloud.addSession(sessionId, { provider, folder, title: 'Work' });
  const ids = addHubSession(w.db, { sessionId, folder, agent: provider });
  w.db.prepare("UPDATE threads SET kind = 'chat' WHERE id = ?").run(ids.threadId);
  w.cloud.runningList = [{ sessionId, provider, startedAt: 0, lastSeq: 1 }];
  return ids;
}

test('while Claude works, a message goes into its running turn', async () => {
  const w = chatWorld();
  await runningChat(w, 'c1', 'claude');
  await assert.rejects(w.chats.send('c1', { content: 'also check the footer', attachments: [], force: false }), /still working/);
  const sent = await w.chats.send('c1', { content: 'also check the footer', attachments: [], force: false, queue: true });
  assert.equal(sent.delivery, 'steered');
  assert.deepEqual(w.channel.steered.map((entry) => [entry.sessionId, entry.content]), [['c1', 'also check the footer']]);
  assert.equal(w.channel.messages.length, 0);
});

test('while Codex works, messages queue and go together when its run ends; a Stop holds them until "Send now"', async () => {
  const w = chatWorld();
  const { threadId } = await runningChat(w, 'x1', 'codex');
  assert.equal((await w.chats.send('x1', { content: 'then update the docs', attachments: [], force: false, queue: true })).delivery, 'queued');
  await w.chats.send('x1', { content: 'and bump the version', attachments: [], force: false, queue: true });
  assert.deepEqual(w.chats.queuedOf(threadId).map((entry) => entry.content), ['then update the docs', 'and bump the version']);
  assert.equal(w.channel.steered.length, 0, 'Codex is never steered');

  // Stopped: held.
  w.cloud.runningList = [];
  await w.chats.onRunEnded('x1', true);
  assert.equal(w.channel.messages.length, 0);
  assert.equal(w.chats.queuedOf(threadId).length, 2);

  // "Send now": one message, both parts in order.
  await w.chats.flushQueue('x1');
  assert.equal(w.channel.messages.at(-1)!.content, 'then update the docs\n\nand bump the version');
  assert.deepEqual(w.chats.queuedOf(threadId), []);

  // Next time the run ends normally: sent by itself.
  w.cloud.runningList = [{ sessionId: 'x1', provider: 'codex', startedAt: 0, lastSeq: 1 }];
  await w.chats.send('x1', { content: 'one more thing', attachments: [], force: false, queue: true });
  w.cloud.runningList = [];
  await w.chats.onRunEnded('x1', false);
  assert.equal(w.channel.messages.at(-1)!.content, 'one more thing');
  assert.equal((await w.chats.view('x1')).queued.length, 0);
});

test('Claude falls back to the queue when its turn can\'t take a message', async () => {
  const w = chatWorld();
  const { threadId } = await runningChat(w, 'c2', 'claude');
  w.channel.noSteer.add('c2');
  w.live.onEvent({ kind: 'text', sessionId: 'c2', seq: 1, content: 'working' });
  assert.equal((await w.chats.send('c2', { content: 'wait for this', attachments: [], force: false, queue: true })).delivery, 'queued');
  assert.equal(w.chats.queuedOf(threadId).length, 1);
  w.chats.cancelQueued(w.chats.queuedOf(threadId)[0]!.id);
  assert.deepEqual(w.chats.queuedOf(threadId), []);
});

test('an uploaded picture gets a hub URL, so the message you just sent can show it', async () => {
  const w = chatWorld();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const stored = await w.chats.upload('shot.png', 'image/png', png);
  assert.match(stored.previewUrl ?? '', /^\/api\/chat-images\/[0-9a-f]{32}\.png$/);
  assert.equal((await w.chats.upload('notes.txt', 'text/plain', Buffer.from('hi'))).previewUrl, undefined);
});

test('Claude\'s questions: never answered by auto mode or a rule; your picks go back as its answers', async () => {
  const h = harness({ folder });
  chatSession(h, 's1', HUB_AUTO);
  const input = { questions: [{ question: 'Which database?', header: 'Storage', multiSelect: false,
    options: [{ label: 'SQLite', description: 'One file, no server' }, { label: 'Postgres', description: 'A server' }] }] };
  await h.emit(prompt('s1', 'q1', input, h.clock.now, 'AskUserQuestion'));
  assert.equal(approvalCount(h), 1, 'auto mode leaves questions to you');
  const row = h.db.prepare('SELECT id, summary FROM approvals').get() as { id: string; summary: string };
  assert.equal(row.summary, 'Which database?');
  assert.throws(() => h.service.answerLive(row.id, true, null, 'desktop', 'global'), /always ask/);
  h.service.answerQuestions(row.id, { 'Which database?': 'SQLite' }, 'phone');
  assert.deepEqual(answers(h).at(-1), { type: 'chat.permission-response', requestId: 'q1', allow: true,
    updatedInput: { ...input, answers: { 'Which database?': 'SQLite' } } });
  assert.equal((h.db.prepare('SELECT status FROM approvals WHERE id = ?').get(row.id) as { status: string }).status, 'done');
});
