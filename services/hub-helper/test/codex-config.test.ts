import assert from 'node:assert/strict';
import test from 'node:test';

import { codexConfigStatus, hubCodexBlock, withHubBlock, withoutHubBlock } from '../src/codex-config.js';

const URL = 'http://127.0.0.1:3100/mcp';
const existing = 'model = "gpt-5.6-sol"\n\n[projects."/Users/me/repo"]\ntrust_level = "trusted"\n';

test('register appends one marked block; unregister restores the file exactly', () => {
  const registered = withHubBlock(existing, URL);
  assert.equal(codexConfigStatus(registered), 'registered');
  assert.ok(registered.startsWith(existing.trimEnd()));
  assert.ok(registered.includes(hubCodexBlock(URL)));
  assert.equal(withHubBlock(registered, URL), registered, 'registering twice changes nothing');
  assert.equal(withoutHubBlock(registered), existing);
});

test('an agent-hub server hub-helper did not write is never touched', () => {
  const foreign = `${existing}\n[mcp_servers.agent-hub]\ncommand = "something-else"\n`;
  assert.equal(codexConfigStatus(foreign), 'conflict');
  assert.throws(() => withHubBlock(foreign, URL), /leaving it alone/);
  assert.equal(withoutHubBlock(foreign), foreign);
});

test('the block reads the token from the environment and pre-approves only the hub server', () => {
  const block = hubCodexBlock(URL);
  assert.match(block, /^bearer_token_env_var = "HUB_MCP_TOKEN"$/m);
  assert.doesNotMatch(block, /[0-9a-f]{32}/, 'no literal token');
  assert.match(block, /^\[mcp_servers\.agent-hub\]$/m);
});
