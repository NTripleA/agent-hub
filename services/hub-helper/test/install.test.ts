import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { NotApprovableError, parseInstall, runApprovable } from '../src/approvals/approvable.js';
import { McpEndpoint } from '../src/mcp.js';
import { ThreadService } from '../src/threads.js';
import { addHubSession, harness, silentLog } from './helpers.js';

function folder(files: Record<string, string> = {}): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-install-')));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

test('npm and pnpm: exact versions only, install scripts off unless asked (and then you see it)', () => {
  const dir = folder({ 'package-lock.json': '{}', 'pnpm-lock.yaml': '' });
  const add = parseInstall({ manager: 'npm', add: ['left-pad@1.3.0', '@types/node@22.10.1'], fromLockfile: false, allowScripts: false }, dir);
  assert.deepEqual(add.steps, [['npm', 'install', '--save-exact', '--ignore-scripts', 'left-pad@1.3.0', '@types/node@22.10.1']]);
  assert.deepEqual(add.notes, []);
  assert.equal(add.kind, 'install_deps');
  assert.equal(add.summary, 'npm install --save-exact --ignore-scripts left-pad@1.3.0 @types/node@22.10.1');

  const ci = parseInstall({ manager: 'npm', add: [], fromLockfile: true, allowScripts: true }, dir);
  assert.deepEqual(ci.steps, [['npm', 'ci']]);
  assert.match(ci.notes![0]!, /Runs the packages' install scripts/);
  assert.deepEqual(parseInstall({ manager: 'pnpm', add: [], fromLockfile: true, allowScripts: false }, dir).steps,
    [['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts']]);

  for (const bad of ['left-pad', 'left-pad@^1.3.0', 'left-pad@latest', 'git+https://github.com/x/y.git', '../local', 'https://evil.example/x.tgz', 'left-pad@1.3.0 && rm -rf ~']) {
    assert.throws(() => parseInstall({ manager: 'npm', add: [bad], fromLockfile: false, allowScripts: false }, dir), NotApprovableError, bad);
  }
  assert.throws(() => parseInstall({ manager: 'npm', add: [], fromLockfile: false, allowScripts: false }, dir), /name the packages/);
  assert.throws(() => parseInstall({ manager: 'npm', add: [], fromLockfile: true, allowScripts: false }, folder()), /no package-lock.json/);
});

test('pip goes into the project\'s .venv, wheels only by default; cargo adds then fetches', () => {
  const dir = folder({ 'requirements.txt': 'requests==2.32.3\n' });
  const pip = parseInstall({ manager: 'pip', add: ['requests==2.32.3', 'rich@13.9.4'], fromLockfile: false, allowScripts: false }, dir);
  assert.deepEqual(pip.steps, [
    ['python3', '-m', 'venv', '.venv'],
    [path.join('.venv', 'bin', 'pip'), 'install', '--only-binary=:all:', 'requests==2.32.3', 'rich==13.9.4'],
  ]);
  assert.ok(pip.notes!.some((note) => note.includes('Creates a .venv')));
  assert.ok(pip.notes!.some((note) => note.includes('requirements.txt')));
  fs.mkdirSync(path.join(dir, '.venv'));
  const fromFile = parseInstall({ manager: 'pip', add: [], fromLockfile: true, allowScripts: true }, dir);
  assert.deepEqual(fromFile.steps, [[path.join('.venv', 'bin', 'pip'), 'install', '-r', 'requirements.txt']]);
  assert.match(fromFile.notes![0]!, /building packages from source/);
  assert.throws(() => parseInstall({ manager: 'pip', add: ['requests>=2'], fromLockfile: false, allowScripts: false }, dir), NotApprovableError);

  const cargo = parseInstall({ manager: 'cargo', add: ['serde@1.0.210'], fromLockfile: false, allowScripts: false }, folder());
  assert.deepEqual(cargo.steps, [['cargo', 'add', 'serde@1.0.210'], ['cargo', 'fetch']]);
});

test('steps run in order and stop at the first failure, without a shell', async () => {
  const dir = folder();
  const result = await runApprovable({
    kind: 'install_deps', argv: ['node'], cwd: dir, summary: '',
    steps: [['node', '-e', 'console.log("one")'], ['node', '-e', 'process.exit(3)'], ['node', '-e', 'console.log("never")']],
  });
  assert.equal(result.exitCode, 3);
  assert.match(result.stdout, /one/);
  assert.doesNotMatch(result.stdout, /never/);
});

test('request_install: Codex only; recorded as an approval; approving runs exactly those steps and Codex gets the output', async () => {
  const dir = folder({ 'package-lock.json': '{}' });
  const h = harness({ folder: dir });
  addHubSession(h.db, { sessionId: 'codex-1', agent: 'codex', folder: dir, hubRef: 'hub_codex' });
  addHubSession(h.db, { sessionId: 'claude-1', agent: 'claude', folder: dir, hubRef: 'hub_claude' });
  const threads = new ThreadService(h.db, { createSession: async () => ({ sessionId: 'x' }) }, h.channel, 'http://127.0.0.1:3100/mcp', silentLog, h.clock.read);
  const mcp = new McpEndpoint({ db: h.db, approvals: h.service, threads, notifier: h.notifier, events: h.events, clock: h.clock.read });
  const call = async (hubRef: string, args: Record<string, unknown>) => (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'request_install', arguments: { hub_ref: hubRef, reason: 'needs left-pad', ...args } } }) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;

  assert.equal((await call('hub_claude', { manager: 'npm', add: ['left-pad@1.3.0'] })).isError, true);
  assert.match((await call('hub_codex', { manager: 'npm', add: ['left-pad@^1'] })).content[0]!.text, /isn't an exact version/);
  const ok = await call('hub_codex', { manager: 'npm', add: ['left-pad@1.3.0'] });
  assert.equal(ok.isError, undefined, ok.content[0]!.text);
  const item = h.db.prepare("SELECT id, title FROM inbox_items WHERE kind = 'approval'").get() as { id: string; title: string };
  assert.equal(item.title, 'Codex asks to install: left-pad@1.3.0');
  await h.service.onEvent({ kind: 'complete', sessionId: 'codex-1' });
  await h.service.approve(item.id, null, 'phone');
  assert.deepEqual(h.actions.map((action) => action.steps), [[['npm', 'install', '--save-exact', '--ignore-scripts', 'left-pad@1.3.0']]]);
  assert.match(h.channel.messages.at(-1)!.content, /^Approved and run by the hub \(once\): npm install --save-exact --ignore-scripts left-pad@1.3.0/);
});
