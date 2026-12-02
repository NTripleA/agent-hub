import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { actionHash, canonicalJson } from '../src/approvals/action.js';
import { NotApprovableError, parseApprovable, runApprovable, splitCommand } from '../src/approvals/approvable.js';

test('"the same action": cosmetic fields don\'t count, anything that changes the effect does', () => {
  const base = actionHash('Bash', { command: 'npm install x', description: 'Install' });
  assert.equal(actionHash('Bash', { description: 'Add x', command: 'npm install x', timeout: 60000 }), base);
  assert.equal(actionHash('Bash', { command: 'npm install x', run_in_background: false }), base);
  assert.notEqual(actionHash('Bash', { command: 'npm install x y' }), base);
  assert.notEqual(actionHash('Bash', { command: 'npm install x', run_in_background: true }), base);
  assert.notEqual(actionHash('Write', { file_path: '/a', content: '1' }), actionHash('Write', { file_path: '/a', content: '2' }));
  assert.equal(actionHash('Other', { b: 1, a: [2, { d: 3, c: 4 }] }), actionHash('Other', { a: [2, { c: 4, d: 3 }], b: 1 }));
  assert.equal(canonicalJson({ b: 1, a: undefined, c: [1] }), '{"b":1,"c":[1]}');
});

test('split without a shell: quotes group words, shell syntax is refused', () => {
  assert.deepEqual(splitCommand(`gh pr create --title "Audio preview" --body 'line one\nline two'`),
    ['gh', 'pr', 'create', '--title', 'Audio preview', '--body', 'line one\nline two']);
  for (const bad of ['git push; rm -rf ~', 'git push | tee x', 'git push && echo', 'echo $(id)', 'echo `id`', 'git push > out', 'echo "$HOME"', 'echo "unterminated']) {
    assert.throws(() => splitCommand(bad), NotApprovableError, bad);
  }
});

test('approvable: git push and gh pr create, conservatively', () => {
  const cwd = process.cwd();
  for (const ok of ['git push', 'git push origin', 'git push -u origin ah-012-audio-preview', 'git push origin feature/x:feature/x',
    'gh pr create --title "Audio preview" --body "Done" --base main --draft', 'gh pr create --fill', 'gh pr create --title=X -B main']) {
    assert.doesNotThrow(() => parseApprovable(ok, cwd), ok);
  }
  for (const bad of ['git push --force', 'git push -f origin main', 'git push origin +main', 'git push origin :main', 'git push --delete origin x',
    'git push --mirror', 'git push origin a b c', 'gh pr create --web', 'gh pr merge 3', 'gh pr create --repo other/repo',
    'npm install left-pad', 'curl https://example.com', 'git commit -m x']) {
    assert.throws(() => parseApprovable(bad, cwd), NotApprovableError, bad);
  }
});

test('approvable: only the board\'s registered upload scripts, resolved inside the folder', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-upload-')));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.writeFileSync(path.join(dir, 'scripts', 'upload.sh'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'scripts', 'other.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-outside-')));
  fs.writeFileSync(path.join(outside, 'evil.sh'), '#!/bin/sh\n', { mode: 0o755 });
  fs.symlinkSync(path.join(outside, 'evil.sh'), path.join(dir, 'scripts', 'link.sh'));

  const action = parseApprovable('./scripts/upload.sh "Lanterns" track.mp3', dir, ['scripts/upload.sh']);
  assert.equal(action.kind, 'upload_script');
  assert.deepEqual(action.argv, [path.join(dir, 'scripts', 'upload.sh'), 'Lanterns', 'track.mp3']);
  assert.throws(() => parseApprovable('./scripts/other.sh', dir, ['scripts/upload.sh']), NotApprovableError);
  assert.throws(() => parseApprovable('./scripts/link.sh', dir, ['scripts/link.sh']), NotApprovableError, 'a registered symlink pointing outside is ignored');
  assert.throws(() => parseApprovable('./scripts/upload.sh', dir, []), NotApprovableError);
});

test('runApprovable runs argv directly (no shell) and trims output', async () => {
  const result = await runApprovable({ kind: 'git_push', argv: [process.execPath, '-e', 'console.log("out; $(not expanded)"); console.error("err"); process.exit(3)'],
    cwd: process.cwd(), summary: 'x' });
  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout.trim(), 'out; $(not expanded)');
  assert.equal(result.stderr.trim(), 'err');
  const missing = await runApprovable({ kind: 'git_push', argv: ['/nonexistent/bin'], cwd: process.cwd(), summary: 'x' });
  assert.match(missing.error ?? '', /ENOENT/);
});
