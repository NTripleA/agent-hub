import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { backupPlist } from '../src/service.js';

const script = path.join(import.meta.dirname, '..', 'scripts', 'backup-db.sh');

test('the nightly backup is consistent while hub-helper writes, keeps the newest N, and restores', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-backup-')));
  fs.mkdirSync(path.join(dir, 'dot'));
  fs.writeFileSync(path.join(dir, 'dot', 'MEMORY.md'), '# memory\n');
  const db = new Database(path.join(dir, 'hub.db'));
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE t (n INTEGER)');
  // Rows still in the WAL (not checkpointed) must be in the backup: a file copy of hub.db alone would miss them.
  const insert = db.prepare('INSERT INTO t VALUES (?)');
  for (let n = 0; n < 500; n += 1) {
    insert.run(n);
  }
  const run = () => execFileSync('/bin/sh', [script], { encoding: 'utf8', env: { ...process.env, HUB_DATA_DIR: dir, HUB_BACKUP_KEEP: '3' } });
  for (let i = 0; i < 5; i += 1) {
    assert.match(run(), /backup ok: .*hub-\d{4}-\d{2}-\d{2}_\d{6}\.db/);
    await new Promise((resolve) => setTimeout(resolve, 1100)); // distinct timestamps
  }
  const kept = fs.readdirSync(path.join(dir, 'backups')).filter((name) => name.endsWith('.db')).sort();
  assert.equal(kept.length, 3, 'only the newest 3 kept');
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).filter((name) => name.endsWith('-dot.tgz')).length, 3, 'Dot\'s memory too');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).filter((name) => /-(wal|shm)$/.test(name)), [], 'one self-contained file each');
  assert.equal((fs.statSync(path.join(dir, 'backups')).mode & 0o777), 0o700);
  const newest = path.join(dir, 'backups', kept.at(-1)!);
  assert.equal(fs.statSync(newest).mode & 0o777, 0o600);
  const copy = new Database(newest, { readonly: true });
  assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n, 500, 'WAL rows included');
  copy.close();
  db.close();
  assert.throws(() => execFileSync('/bin/sh', [script], { env: { ...process.env, HUB_DATA_DIR: path.join(dir, 'nope') }, stdio: 'pipe' }), /no database/);
});

test('the backup job is a valid launchd plist that runs nightly at 03:30', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plist-')), 'b.plist');
  fs.writeFileSync(file, backupPlist({ script: '/x/backup-db.sh', logFile: '/x/backup.log', dataDir: '/x/.agent-hub' }));
  assert.match(execFileSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' }), /OK/);
  const json = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })) as Record<string, unknown>;
  assert.deepEqual(json.StartCalendarInterval, { Hour: 3, Minute: 30 });
  assert.deepEqual(json.ProgramArguments, ['/bin/sh', '/x/backup-db.sh']);
});
