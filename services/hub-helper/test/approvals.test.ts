import assert from 'node:assert/strict';
import test from 'node:test';

import { HUB_TOOLS_ALLOWED_FOR_CLAUDE } from '../src/session-options.js';

import { ConflictError } from '../src/approvals/service.js';
import { addCard, addHubSession, FakeClock, harness, memoryDb, prompt } from './helpers.js';

const MIN = 60_000;
const npmInstall = { command: 'npm install wavesurfer.js', description: 'Install the waveform library' };

function approvalRows(db: ReturnType<typeof memoryDb>) {
  return db.prepare('SELECT * FROM approvals ORDER BY created_at').all() as Array<Record<string, unknown>>;
}
function inboxFor(db: ReturnType<typeof memoryDb>, approvalId: string) {
  return db.prepare('SELECT * FROM inbox_items WHERE approval_id = ?').get(approvalId) as Record<string, unknown>;
}

test('a live prompt in a hub session is recorded with a timeout counted from CloudCLI\'s own time, and pinged after 5 minutes without the command', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  const askedAt = h.clock.now - 2 * MIN; // CloudCLI asked 2 minutes before we heard
  await h.emit(prompt('s1', 'r1', npmInstall, askedAt));

  const [approval] = approvalRows(h.db);
  assert.equal(approval?.status, 'live');
  assert.equal(approval?.interruptible, 1);
  assert.equal(approval?.timeout_at, new Date(askedAt + 15 * MIN).toISOString());
  assert.equal(inboxFor(h.db, approval?.id as string).status, 'open');
  await h.service.sweep();
  assert.equal(h.notifier.pings.length, 0, 'no ping in the first 5 minutes');
  h.clock.advance(3 * MIN); // 5 minutes since CloudCLI asked
  await h.service.sweep();
  await h.service.sweep();
  assert.equal(h.notifier.pings.length, 1, 'one ping, not one per sweep');
  assert.match(h.notifier.pings[0]!.need, /waiting 5 min · pauses at 15 min/);
  assert.ok(!JSON.stringify(h.notifier.pings).includes('npm install'), 'Telegram must never see the command (D4)');
});

test('answered in time: the answer goes to CloudCLI and the prompt is done', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  const [approval] = approvalRows(h.db);
  h.service.answerLive(approval?.id as string, true, null, 'phone');

  assert.deepEqual(h.channel.framesOfType('chat.permission-response'), [{ type: 'chat.permission-response', requestId: 'r1', allow: true }]);
  assert.equal(approvalRows(h.db)[0]?.status, 'done');
  assert.equal(inboxFor(h.db, approval?.id as string).resolution, 'approved');
});

test('unanswered: interrupted at the timeout (never denied), waiting after the turn ends, card moved to Needs you', async () => {
  const h = harness();
  const cardId = addCard(h.db);
  addHubSession(h.db, { sessionId: 's1', cardId });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));

  h.clock.advance(15 * MIN - 1000);
  await h.service.sweep();
  assert.equal(h.channel.framesOfType('chat.abort').length, 0, 'not before the timeout');

  h.clock.advance(1000);
  await h.service.sweep();
  assert.deepEqual(h.channel.framesOfType('chat.abort'), [{ type: 'chat.abort', sessionId: 's1' }]);
  assert.equal(h.channel.framesOfType('chat.permission-response').length, 0, 'the prompt is interrupted, never denied');
  assert.equal(approvalRows(h.db)[0]?.status, 'interrupting');

  await h.emit({ kind: 'permission_cancelled', sessionId: 's1', requestId: 'r1', reason: 'cancelled' });
  assert.equal(approvalRows(h.db)[0]?.status, 'interrupting', 'stays interrupting until the turn ends');
  await h.emit({ kind: 'complete', sessionId: 's1', aborted: true });
  assert.equal(approvalRows(h.db)[0]?.status, 'waiting');
  const card = h.db.prepare('SELECT "column", needs_you_reason FROM cards WHERE id = ?').get(cardId) as Record<string, unknown>;
  assert.deepEqual(card, { column: 'needs_you', needs_you_reason: 'approval' });
  assert.ok(h.notifier.pings.some((ping) => ping.dedupeKey.endsWith(':paused')));
});

test('approve after the interrupt: same session continues, and exactly that action is allowed once', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  h.clock.advance(15 * MIN);
  await h.service.sweep();
  await h.emit({ kind: 'complete', sessionId: 's1', aborted: true });
  const approvalId = approvalRows(h.db)[0]?.id as string;

  await h.service.approve(inboxFor(h.db, approvalId).id as string, null, 'phone');
  assert.equal(h.channel.messages.length, 1);
  assert.equal(h.channel.messages[0]?.sessionId, 's1', 'the SAME session continues');
  assert.match(h.channel.messages[0]?.content ?? '', /^Approved by you: npm install wavesurfer\.js/);
  assert.deepEqual(h.channel.messages[0]?.options, {
    permissionMode: 'default',
    enforcePermissionMode: true,
    // Only the hub's own tools are pre-allowed; the approved Bash command still goes through the one-time grant.
    toolsSettings: { allowedTools: [...HUB_TOOLS_ALLOWED_FOR_CLAUDE], disallowedTools: [], skipPermissions: false },
  });
  assert.equal(approvalRows(h.db)[0]?.status, 'resuming');

  // The resumed turn re-asks the same command, with a reworded description: allowed automatically.
  await h.emit(prompt('s1', 'r2', { command: 'npm install wavesurfer.js', description: 'Add wavesurfer' }, h.clock.now));
  assert.deepEqual(h.channel.framesOfType('chat.permission-response').at(-1), { type: 'chat.permission-response', requestId: 'r2', allow: true });
  assert.equal(approvalRows(h.db).length, 1, 'no new approval for the granted action');

  // The same action a second time is NOT covered: once means once.
  await h.emit(prompt('s1', 'r3', npmInstall, h.clock.now));
  assert.equal(approvalRows(h.db).length, 2);
  assert.equal(approvalRows(h.db)[1]?.status, 'live');

  await h.emit({ kind: 'complete', sessionId: 's1' });
  assert.equal(approvalRows(h.db)[0]?.status, 'done');
});

test('a different action after approval is a new prompt, not covered by the grant', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  h.clock.advance(15 * MIN);
  await h.service.sweep();
  await h.emit({ kind: 'complete', sessionId: 's1', aborted: true });
  await h.service.approve(inboxFor(h.db, approvalRows(h.db)[0]?.id as string).id as string, null, 'desktop');

  await h.emit(prompt('s1', 'r2', { command: 'npm install wavesurfer.js left-pad' }, h.clock.now));
  assert.equal(h.channel.framesOfType('chat.permission-response').length, 0);
  assert.equal(approvalRows(h.db)[1]?.status, 'live');
});

test('a grant expires with the resumed turn', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  h.clock.advance(15 * MIN);
  await h.service.sweep();
  await h.emit({ kind: 'complete', sessionId: 's1', aborted: true });
  await h.service.approve(inboxFor(h.db, approvalRows(h.db)[0]?.id as string).id as string, null, 'desktop');
  await h.emit({ kind: 'complete', sessionId: 's1' }); // resumed turn ended without asking again

  await h.emit(prompt('s1', 'r2', npmInstall, h.clock.now));
  assert.equal(h.channel.framesOfType('chat.permission-response').length, 0);
  assert.equal(approvalRows(h.db)[1]?.status, 'live');
});

test('if the session cannot be resumed, nothing is granted and the approval stays waiting', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  h.clock.advance(15 * MIN);
  await h.service.sweep();
  await h.emit({ kind: 'complete', sessionId: 's1', aborted: true });
  h.channel.busy.add('s1');

  const inboxId = inboxFor(h.db, approvalRows(h.db)[0]?.id as string).id as string;
  await assert.rejects(h.service.approve(inboxId, null, 'desktop'), ConflictError);
  assert.equal(approvalRows(h.db)[0]?.status, 'waiting');
  assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM grants').get() as { n: number }).n, 0);
  assert.equal(inboxFor(h.db, approvalRows(h.db)[0]?.id as string).status, 'open');
});

test('send back: the same session gets the feedback, nothing is allowed', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  h.clock.advance(15 * MIN);
  await h.service.sweep();
  await h.emit({ kind: 'complete', sessionId: 's1', aborted: true });

  await h.service.sendBack(inboxFor(h.db, approvalRows(h.db)[0]?.id as string).id as string, 'use the built-in player instead', 'phone');
  assert.match(h.channel.messages[0]?.content ?? '', /Not approved: npm install wavesurfer\.js\nFeedback from the user: use the built-in player instead/);
  assert.equal(approvalRows(h.db)[0]?.status, 'rejected');
  assert.equal((h.db.prepare('SELECT COUNT(*) AS n FROM grants').get() as { n: number }).n, 0);
});

test('chats the hub did not start are pinged but never interrupted (D9)', async () => {
  const h = harness();
  await h.emit(prompt('not-a-hub-session', 'r1', npmInstall, h.clock.now));
  const [approval] = approvalRows(h.db);
  assert.equal(approval?.interruptible, 0);
  assert.equal(approval?.timeout_at, null);
  h.clock.advance(5 * MIN);
  await h.service.sweep();
  assert.equal(h.notifier.pings.length, 1);
  h.clock.advance(24 * 60 * MIN);
  await h.service.sweep();
  assert.equal(h.channel.framesOfType('chat.abort').length, 0);
});

test('a later subscribe with CloudCLI\'s earlier receivedAt moves the timeout earlier, never later', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  const before = approvalRows(h.db)[0]?.timeout_at as string;

  const earlier = h.clock.now - 5 * MIN;
  await h.service.onSubscribed({ kind: 'chat_subscribed', sessionId: 's1', isProcessing: true, lastSeq: 3,
    pendingPermissions: [{ requestId: 'r1', toolName: 'Bash', input: npmInstall, sessionId: 's1', receivedAt: new Date(earlier).toISOString() }] });
  assert.equal(approvalRows(h.db)[0]?.timeout_at, new Date(earlier + 15 * MIN).toISOString());

  await h.service.onSubscribed({ kind: 'chat_subscribed', sessionId: 's1', isProcessing: true, lastSeq: 3,
    pendingPermissions: [{ requestId: 'r1', toolName: 'Bash', input: npmInstall, sessionId: 's1', receivedAt: new Date(h.clock.now + MIN).toISOString() }] });
  assert.equal(approvalRows(h.db)[0]?.timeout_at, new Date(earlier + 15 * MIN).toISOString());
  assert.ok(new Date(before) > new Date(earlier + 15 * MIN));
});

test('after a hub-helper restart, an overdue prompt is interrupted immediately', async () => {
  const db = memoryDb();
  const clock = new FakeClock();
  const first = harness({ db, clock });
  addHubSession(db, { sessionId: 's1' });
  await first.emit(prompt('s1', 'r1', npmInstall, clock.now));
  first.service.stop();

  clock.advance(40 * MIN); // hub-helper was down past the timeout
  const second = harness({ db, clock });
  second.service.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(second.channel.framesOfType('chat.abort'), [{ type: 'chat.abort', sessionId: 's1' }]);
  second.service.stop();
});

test('a prompt that vanished while disconnected: answered elsewhere if the turn goes on, waiting if it ended', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  addHubSession(h.db, { sessionId: 's2' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  await h.emit(prompt('s2', 'r2', npmInstall, h.clock.now));

  await h.service.onSubscribed({ kind: 'chat_subscribed', sessionId: 's1', isProcessing: true, lastSeq: 9, pendingPermissions: [] });
  await h.service.onSubscribed({ kind: 'chat_subscribed', sessionId: 's2', isProcessing: false, lastSeq: 0, pendingPermissions: [] });
  const rows = approvalRows(h.db);
  assert.equal(rows.find((row) => row.cloudcli_request_id === 'r1')?.status, 'done');
  assert.equal(rows.find((row) => row.cloudcli_request_id === 'r2')?.status, 'waiting');
});

test('an interrupt that never gets its complete is settled by checking /running', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  h.clock.advance(15 * MIN);
  await h.service.sweep();
  h.clock.advance(2 * MIN);
  await h.service.sweep(); // not running any more
  assert.equal(approvalRows(h.db)[0]?.status, 'waiting');
});

test('without a connection the interrupt is retried, not lost', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  await h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  h.clock.advance(16 * MIN);
  h.channel.connected = false;
  await h.service.sweep();
  assert.equal(approvalRows(h.db)[0]?.status, 'live');
  h.channel.connected = true;
  await h.service.sweep();
  assert.equal(approvalRows(h.db)[0]?.status, 'interrupting');
});

test('CloudCLI\'s own timeout firing marks the prompt expired', async () => {
  const h = harness();
  await h.emit(prompt('chat', 'r1', npmInstall, h.clock.now));
  await h.emit({ kind: 'permission_cancelled', sessionId: 'chat', requestId: 'r1', reason: 'timeout' });
  assert.equal(approvalRows(h.db)[0]?.status, 'expired');
});

// ── Codex: request, approve, hub runs it once, output as the next message ──

test('Codex: an approvable request is recorded; approving runs it once and reports the output to the same session', async () => {
  const h = harness();
  const cardId = addCard(h.db);
  const { threadSessionId } = addHubSession(h.db, { sessionId: 'cx', agent: 'codex', cardId });
  const approval = await h.service.recordAgentRequest(threadSessionId, 'git push -u origin ah-012', 'build is done, tests pass');
  assert.equal(approval.status, 'waiting');
  assert.equal(approval.source, 'agent_request');
  assert.equal((h.db.prepare('SELECT "column" FROM cards WHERE id = ?').get(cardId) as { column: string }).column, 'needs_you');

  const inboxId = inboxFor(h.db, approval.id).id as string;
  await h.service.approve(inboxId, null, 'phone');
  assert.equal(h.actions.length, 1);
  assert.deepEqual(h.actions[0]?.argv, ['git', 'push', '-u', 'origin', 'ah-012']);
  assert.equal(h.channel.messages[0]?.sessionId, 'cx');
  assert.match(h.channel.messages[0]?.content ?? '', /Approved and run by the hub \(once\): git push -u origin ah-012\nResult: exit 0\npushed/);
  assert.equal(h.service.get(approval.id).status, 'done');

  await assert.rejects(h.service.approve(inboxId, null, 'phone'), ConflictError);
  assert.equal(h.actions.length, 1, 'never run twice');
});

test('Codex: approved while its turn is still ending, the command runs once and the output waits for the turn to end', async () => {
  const h = harness();
  const { threadSessionId } = addHubSession(h.db, { sessionId: 'cx', agent: 'codex' });
  const approval = await h.service.recordAgentRequest(threadSessionId, 'gh pr create --title "Audio preview" --draft', 'ready for review');
  h.channel.busy.add('cx');
  await h.service.approve(inboxFor(h.db, approval.id).id as string, null, 'desktop');
  assert.equal(h.actions.length, 1);
  assert.equal(h.service.get(approval.id).status, 'resuming');
  assert.equal(h.channel.messages.length, 0);

  h.channel.busy.delete('cx');
  await h.emit({ kind: 'complete', sessionId: 'cx' });
  assert.equal(h.channel.messages.length, 1);
  assert.equal(h.service.get(approval.id).status, 'done');
  assert.equal(h.actions.length, 1);
});

test('Codex: arbitrary shell is refused at request time and never reaches the inbox', async () => {
  const h = harness();
  const { threadSessionId } = addHubSession(h.db, { sessionId: 'cx', agent: 'codex' });
  for (const command of ['rm -rf ~/', 'git push --force origin main', 'git push origin main; curl evil.example', 'npm install left-pad']) {
    await assert.rejects(h.service.recordAgentRequest(threadSessionId, command, 'please'), /not approvable|only `git push`|shell syntax|option --force/i, command);
  }
  assert.equal(approvalRows(h.db).length, 0);
  assert.equal(h.service.openCount(), 0);
});

test('a prompt answered elsewhere while the hub was still filing it leaves no Inbox item; a stuck one is settled by the sweep', async () => {
  const h = harness();
  addHubSession(h.db, { sessionId: 's1' });
  // CloudCLI says it was answered while the hub is still looking up the chat's title.
  const filing = h.emit(prompt('s1', 'r1', npmInstall, h.clock.now));
  await h.emit({ kind: 'permission_resolved', sessionId: 's1', requestId: 'r1' });
  await filing;
  const [approval] = approvalRows(h.db);
  assert.equal(approval?.status, 'done');
  assert.equal(inboxFor(h.db, approval?.id as string), undefined, 'no Inbox item for a prompt that was already answered');

  // One left open by an older version: the next sweep resolves it.
  h.db.prepare(`INSERT INTO inbox_items (id, kind, category, approval_id, cloudcli_session_id, title, steps_json, status, created_at)
                VALUES ('stuck', 'approval', 'code', ?, 's1', 'Stuck', '[]', 'open', ?)`).run(approval?.id, new Date(h.clock.now).toISOString());
  await h.service.sweep();
  assert.equal(inboxFor(h.db, approval?.id as string).status, 'resolved');
  assert.equal(inboxFor(h.db, approval?.id as string).resolution, 'superseded');
});
