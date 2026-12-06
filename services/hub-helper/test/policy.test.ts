import assert from 'node:assert/strict';
import test from 'node:test';

import { allowedByRules, autoDecision, rulesFor, splitShell } from '../src/approvals/policy.js';

const folder = '/Users/me/site';
const bash = (command: string) => ({ toolName: 'Bash', input: { command }, folder });
const gated = (command: string) => {
  const result = rulesFor(bash(command));
  return 'gated' in result ? result.gated : null;
};

test('splitShell reads compound commands, quotes and redirects, and refuses substitutions', () => {
  assert.deepEqual(splitShell('cd "a b" && git diff --stat | grep -n x; echo \'hi; there\' 2>&1 >/dev/null')!.commands,
    [['cd', 'a b'], ['git', 'diff', '--stat'], ['grep', '-n', 'x'], ['echo', 'hi; there']]);
  assert.deepEqual(splitShell('echo hi > out.txt')!.redirects, ['out.txt']);
  assert.deepEqual(splitShell('FOO=1 npm test')!.commands, [['npm', 'test']]);
  assert.equal(splitShell('echo $(whoami)'), null);
  assert.equal(splitShell('echo `whoami`'), null);
  assert.equal(splitShell('echo "$(id)"'), null);
  assert.equal(splitShell('(cd x; ls)'), null);
});

test('always-allow rules name each command by its prefix; gated commands get none', () => {
  assert.deepEqual(rulesFor(bash('cd "/Users/me/site" && git diff 96b..b00 | grep -n -iE \'x|y\' | head; git log --oneline')),
    { rules: ['Bash(cd:*)', 'Bash(git diff:*)', 'Bash(grep:*)', 'Bash(head:*)', 'Bash(git log:*)'] });
  assert.deepEqual(rulesFor(bash('npm run build')), { rules: ['Bash(npm run:*)'] });
  assert.deepEqual(rulesFor({ toolName: 'Edit', input: { file_path: '/Users/me/notes/a.md' }, folder }), { rules: ['Edit(//Users/me/notes/**)'] });
  assert.deepEqual(rulesFor({ toolName: 'WebFetch', input: { url: 'https://docs.example.com/x' }, folder }), { rules: ['WebFetch(domain:docs.example.com)'] });
  assert.deepEqual(rulesFor({ toolName: 'mcp__github__list_issues', input: {}, folder }), { rules: ['mcp__github__list_issues'] });
});

test('gated: pushes, GitHub writes, installs, publishing, network, sudo, inline code, writes outside the folder', () => {
  for (const command of [
    'git push origin hub', 'cd x && git push', 'gh pr create --fill', 'gh api -X POST /repos/a/b/issues', 'npm install left-pad', 'npm publish',
    'pnpm add zod', 'pip install requests', 'brew install jq', 'npx some-tool', 'curl https://example.com', 'scp a b:', 'ssh host', 'sudo rm x',
    'python3 -c "print(1)"', 'node -e "1"', 'bash -c "ls"', 'rm -rf /tmp/x', 'rm -rf ~/Documents', 'cp secrets.txt ../elsewhere/', 'echo hi > /etc/hosts',
    'cd /tmp && rm -rf build', 'git reset --hard HEAD~1', 'git clean -fd', 'git config --global user.name x', 'docker run alpine', 'xargs rm', 'eval "$X"',
    'launchctl kickstart -k gui/501/x', 'open https://example.com', 'echo $(cat ~/.ssh/id_rsa)',
  ]) {
    assert.ok(gated(command), `${command} should be gated`);
  }
});

test('not gated: everyday reading, building and testing inside the folder', () => {
  for (const command of [
    'git status', 'git diff --stat', 'git log --oneline -5', 'git add -A && git commit -m "x"', 'ls -la', 'cat README.md | head', 'grep -rn foo src',
    'npm test', 'npm run build', 'npx tsc --noEmit'.replace('npx ', 'node_modules/.bin/'), 'rm -rf dist', 'mkdir -p out/logs', 'echo hi > out.txt',
    'gh pr view 12', 'gh pr list', 'gh api repos/a/b/pulls', 'cargo test', 'go test ./...', 'node scripts/build.mjs', 'python3 tools/check.py',
    'sed -n 1,20p file.ts', 'cd sub && rm -f stale.json', 'echo done 2>&1 >/dev/null',
  ]) {
    assert.equal(gated(command), null, `${command} should not be gated`);
  }
});

test('stored rules cover later prompts: every command must match; path rules cover subfolders', () => {
  const stored = ['Bash(cd:*)', 'Bash(git diff:*)', 'Bash(grep:*)', 'Edit(//Users/me/notes/**)'];
  assert.ok(allowedByRules(bash('cd sub && git diff HEAD | grep x'), stored));
  assert.ok(!allowedByRules(bash('git diff && git push'), stored), 'a gated part is never covered');
  assert.ok(!allowedByRules(bash('git diff | wc -l'), stored), 'wc was never allowed');
  assert.ok(allowedByRules({ toolName: 'Write', input: { file_path: '/Users/me/notes/2026/a.md' }, folder }, stored));
  assert.ok(allowedByRules({ toolName: 'Read', input: { file_path: '/Users/me/notes/a.md' }, folder }, stored), 'edit covers read');
  assert.ok(!allowedByRules({ toolName: 'Write', input: { file_path: '/Users/me/notes-old/a.md' }, folder }, stored));
});

test('auto · hub checks: allows work in the folder, asks for the rest', () => {
  assert.deepEqual(autoDecision(bash('npm test && git commit -am wip')), { allow: true });
  assert.equal(autoDecision(bash('git push')).allow, false);
  assert.deepEqual(autoDecision({ toolName: 'Edit', input: { file_path: `${folder}/src/a.ts` }, folder }), { allow: true });
  assert.equal(autoDecision({ toolName: 'Write', input: { file_path: '/Users/me/.zshrc' }, folder }).allow, false);
  assert.equal(autoDecision({ toolName: 'Edit', input: { file_path: `${folder}/../other/a.ts` }, folder }).allow, false);
  assert.equal(autoDecision({ toolName: 'WebFetch', input: { url: 'https://x.y' }, folder }).allow, false, 'fetching an address could carry data out');
  assert.equal(autoDecision({ toolName: 'mcp__github__create_issue', input: {}, folder }).allow, false);
  assert.deepEqual(autoDecision({ toolName: 'mcp__agent-hub__report_result', input: {}, folder }), { allow: true });
});
