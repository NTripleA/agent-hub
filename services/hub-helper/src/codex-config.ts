/**
 * Registers the hub tools with Codex (BUILD-PLAN.md section 12, D1).
 *
 * Codex ignores project-level MCP servers, so the only working route is one
 * global entry in ~/.codex/config.toml. It is written as a marked block, after
 * a timestamped backup, and `unregister` removes exactly that block. Without
 * HUB_MCP_TOKEN in its environment (any Codex not started by CloudCLI) Codex
 * skips the server, and with it the tools do nothing outside hub sessions.
 *
 *   npm run codex:status | codex:register | codex:unregister
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BEGIN = '# >>> agent-hub tools (managed by hub-helper; remove with `npm run codex:unregister`)';
const END = '# <<< agent-hub tools';

export function hubCodexBlock(mcpUrl: string): string {
  return [
    BEGIN,
    '[mcp_servers.agent-hub]',
    `url = "${mcpUrl}"`,
    'bearer_token_env_var = "HUB_MCP_TOKEN"',
    '# CloudCLI runs Codex with approval policy "never", which blocks MCP calls unless pre-approved.',
    '# Safe here: request_approval only records a request; nothing runs until you approve it.',
    'default_tools_approval_mode = "approve"',
    END,
  ].join('\n');
}

export type CodexConfigStatus = 'registered' | 'absent' | 'conflict';

/** `conflict`: an agent-hub server exists that this tool didn't write; it is never touched. */
export function codexConfigStatus(content: string): CodexConfigStatus {
  if (content.includes(BEGIN) && content.includes(END)) {
    return 'registered';
  }
  return /^\s*\[mcp_servers\.(agent-hub|"agent-hub")\]/m.test(content) ? 'conflict' : 'absent';
}

export function withHubBlock(content: string, mcpUrl: string): string {
  const status = codexConfigStatus(content);
  if (status === 'conflict') {
    throw new Error('~/.codex/config.toml already has an [mcp_servers.agent-hub] table that hub-helper did not write; leaving it alone');
  }
  const base = status === 'registered' ? withoutHubBlock(content) : content;
  return `${base.replace(/\s*$/, '')}\n\n${hubCodexBlock(mcpUrl)}\n`;
}

export function withoutHubBlock(content: string): string {
  const start = content.indexOf(BEGIN);
  const end = content.indexOf(END);
  if (start === -1 || end === -1 || end < start) {
    return content;
  }
  return `${content.slice(0, start).replace(/\s*$/, '')}\n${content.slice(end + END.length).replace(/^\n/, '')}`.replace(/^\n$/, '');
}

function backup(file: string): string {
  const copy = `${file}.agent-hub-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(file, copy);
  return copy;
}

function run(): void {
  const file = process.env.CODEX_CONFIG ?? path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'config.toml');
  const mcpUrl = `http://127.0.0.1:${process.env.HUB_PORT ?? '3100'}/mcp`;
  const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const command = process.argv[2];
  if (command === 'status') {
    console.log(`${file}: ${codexConfigStatus(content)}`);
    return;
  }
  if (command === 'register' || command === 'unregister') {
    const next = command === 'register' ? withHubBlock(content, mcpUrl) : withoutHubBlock(content);
    if (next === content) {
      console.log(`${file}: nothing to change (${codexConfigStatus(content)})`);
      return;
    }
    const saved = fs.existsSync(file) ? backup(file) : null;
    fs.writeFileSync(file, next, { mode: 0o600 });
    console.log(`${file}: ${command}ed${saved ? ` (backup: ${saved})` : ''}`);
    return;
  }
  console.error('usage: codex-config status|register|unregister');
  process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('src', 'codex-config.ts'))) {
  run();
}
