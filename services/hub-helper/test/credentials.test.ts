import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { CloudCliTokens, loadCloudCliIdentity, parseCloudCliEnv, StartupError, verifyHs256 } from '../src/cloudcli/credentials.js';
import { CloudCliError } from '../src/cloudcli/rest.js';
import { createLogger } from '../src/log.js';
import { cloudCliConfigStale, maxApprovalTimeoutMinutes, selfTest } from '../src/startup.js';

function cloudCliFixture(opts: { secret?: string | null; user?: boolean; env?: string; relativeDb?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cred-'));
  const dbPath = path.join(dir, 'data', 'auth.db');
  fs.mkdirSync(path.dirname(dbPath));
  const db = new Database(dbPath);
  db.exec('CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, is_active INTEGER)');
  if (opts.secret !== null) {
    db.prepare("INSERT INTO app_config VALUES ('jwt_secret', ?)").run(opts.secret ?? 'db-secret-value');
  }
  if (opts.user !== false) {
    db.prepare("INSERT INTO users VALUES (7, 'owner', 1)").run();
  }
  db.close();
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, opts.env ?? `DATABASE_PATH=${opts.relativeDb ? 'data/auth.db' : dbPath}\nCLAUDE_TOOL_APPROVAL_TIMEOUT_MS=7200000\n`);
  return { dir, envPath, dbPath };
}

test('the .env parser matches CloudCLI\'s: comments, first "=" splits, no quote stripping, first value wins', () => {
  assert.deepEqual(parseCloudCliEnv('# c\nA=1\nB=x=y\nC="q"\nA=2\n  D = spaced \nEMPTY=\n'), { A: '1', B: 'x=y', C: '"q"', 'D ': 'spaced', EMPTY: '' });
});

test('the secret is read read-only from the database CloudCLI\'s .env names, and tokens verify against it', () => {
  const { envPath, dbPath } = cloudCliFixture();
  const before = fs.statSync(dbPath).mtimeMs;
  const identity = loadCloudCliIdentity(envPath);
  assert.equal(identity.secretSource, 'database');
  assert.equal(identity.userId, 7);
  assert.equal(identity.approvalTimeoutMs, 7_200_000);
  const token = new CloudCliTokens(identity).get();
  const payload = verifyHs256(token, 'db-secret-value');
  assert.ok(payload);
  assert.equal(payload.userId, 7);
  assert.equal((payload.exp as number) - (payload.iat as number), 900, '15-minute tokens');
  assert.equal(fs.statSync(dbPath).mtimeMs, before, 'the database is not written');
  assert.ok(!JSON.stringify(identity).includes('db-secret-value'), 'the secret is not exposed on the identity object');
});

test('JWT_SECRET in CloudCLI\'s .env wins, as in CloudCLI', () => {
  const fixture = cloudCliFixture();
  fs.appendFileSync(fixture.envPath, 'JWT_SECRET=env-secret\n');
  const identity = loadCloudCliIdentity(fixture.envPath);
  assert.equal(identity.secretSource, 'env');
  assert.ok(verifyHs256(new CloudCliTokens(identity).get(), 'env-secret'));
});

test('a relative DATABASE_PATH resolves next to the .env', () => {
  assert.equal(loadCloudCliIdentity(cloudCliFixture({ relativeDb: true }).envPath).userId, 7);
});

test('each failure names its step', () => {
  const step = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return (error as StartupError).step;
    }
    return 'no error';
  };
  assert.equal(step(() => loadCloudCliIdentity('/nonexistent/.env')), 'cloudcli-env');
  const noDb = cloudCliFixture({ env: 'DATABASE_PATH=/nonexistent/auth.db\n' });
  assert.equal(step(() => loadCloudCliIdentity(noDb.envPath)), 'cloudcli-database');
  assert.equal(step(() => loadCloudCliIdentity(cloudCliFixture({ secret: null }).envPath)), 'cloudcli-secret');
  assert.equal(step(() => loadCloudCliIdentity(cloudCliFixture({ user: false }).envPath)), 'cloudcli-user');
});

test('tokens are created only when needed, reused, and replaced a minute before expiry', () => {
  const identity = loadCloudCliIdentity(cloudCliFixture().envPath);
  let now = Date.parse('2026-12-02T10:00:00Z');
  const tokens = new CloudCliTokens(identity, () => now);
  const first = tokens.get();
  now += 13 * 60_000;
  assert.equal(tokens.get(), first);
  now += 61_000;
  assert.notEqual(tokens.get(), first);
});

test('the approval-timeout guard: refuse below 60 minutes, allow up to CloudCLI\'s minus 30', () => {
  assert.throws(() => maxApprovalTimeoutMinutes({ approvalTimeoutMs: null, envPath: '/x/.env' }), (error: StartupError) => error.step === 'cloudcli-approval-timeout');
  assert.throws(() => maxApprovalTimeoutMinutes({ approvalTimeoutMs: 59 * 60_000, envPath: '/x/.env' }), StartupError);
  assert.equal(maxApprovalTimeoutMinutes({ approvalTimeoutMs: 7_200_000, envPath: '/x/.env' }), 90);
});

test('stale CloudCLI config is detected from the server marker', () => {
  const { envPath, dir } = cloudCliFixture();
  const marker = path.join(dir, 'local-server.json');
  fs.writeFileSync(marker, JSON.stringify({ updatedAt: new Date(Date.now() - 60_000).toISOString() }));
  assert.equal(cloudCliConfigStale({ envPath }, marker), true);
  fs.writeFileSync(marker, JSON.stringify({ updatedAt: new Date(Date.now() + 60_000).toISOString() }));
  assert.equal(cloudCliConfigStale({ envPath }, marker), false);
  assert.equal(cloudCliConfigStale({ envPath }, path.join(dir, 'missing.json')), null);
});

test('the startup self-test refuses to start with a clear reason', async () => {
  const config = { cloudcliUrl: 'http://127.0.0.1:3001', cloudcliEnvPath: '/x/.env' };
  const failWith = (error: Error) => ({ currentUser: async () => { throw error; } });
  const stepOf = async (promise: Promise<void>) => promise.then(() => 'passed', (error: StartupError) => error.step);
  assert.equal(await stepOf(selfTest({ currentUser: async () => ({ user: { id: 7, username: 'o' } }) }, { userId: 7 }, config)), 'passed');
  assert.equal(await stepOf(selfTest(failWith(new CloudCliError(0, 'unreachable')), { userId: 7 }, config)), 'cloudcli-unreachable');
  assert.equal(await stepOf(selfTest(failWith(new CloudCliError(401, 'Invalid token')), { userId: 7 }, config)), 'cloudcli-token-rejected');
  assert.equal(await stepOf(selfTest({ currentUser: async () => ({ user: { id: 8, username: 'x' } }) }, { userId: 7 }, config)), 'cloudcli-selftest');
});

test('logs never contain tokens or secrets', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOjd9.c2lnbmF0dXJlc2lnbmF0dXJl';
  log.warn(`failed with Bearer ${jwt}`, {
    headers: { authorization: `Bearer ${jwt}`, Cookie: 'a=b' },
    nested: { hubMcpToken: 'x'.repeat(40), list: [jwt] },
    url: 'https://api.telegram.org/bot000000000:FAKEtestTOKENnotREALfakeTESTtoken00/sendMessage',
    error: new Error(`token ${jwt}`),
  });
  const out = lines.join('\n');
  for (const secret of [jwt, 'a=b', 'x'.repeat(40), 'FAKEtestTOKENnotREALfakeTESTtoken00']) {
    assert.ok(!out.includes(secret), `leaked: ${secret.slice(0, 12)}`);
  }
});
