/**
 * Runs hub-helper as a launchd user agent (BUILD-PLAN.md D8), so approvals
 * keep working with no terminal open and it comes back after a crash.
 *
 *   npm run service:status | service:install | service:uninstall | service:print
 *   npm run backup:install | backup:uninstall | backup:status | backup:run
 *
 * - It runs as you (a user agent in ~/Library/LaunchAgents, not a system daemon).
 * - It starts at login. launchd restarts it if it exits with an error, but not
 *   after a clean stop (`service:uninstall` or SIGTERM).
 * - It sets HUB_SERVICE=1, which turns the no-sleep setting on by default.
 * - Logs go to <repo>/.local/logs/hub-helper.log, as with `npm start`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { PACKAGE_DIR } from './config.js';

export const LABEL = 'com.agent-hub.hub-helper';
/** The nightly database backup (scripts/backup-db.sh), its own user agent. */
export const BACKUP_LABEL = 'com.agent-hub.backup';

const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export type PlistInput = { node: string; packageDir: string; logFile: string; path: string };

export function plist(input: PlistInput): string {
  const args = [input.node, '--import', 'tsx', path.join(input.packageDir, 'src', 'main.ts')];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${xml(input.packageDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HUB_SERVICE</key><string>1</string>
    <key>PATH</key><string>${xml(input.path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(input.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(input.logFile)}</string>
</dict>
</plist>
`;
}

/** The backup job: 03:30 every night. launchd runs a missed time when the Mac wakes. */
export function backupPlist(input: { script: string; logFile: string; dataDir: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${BACKUP_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${xml(input.script)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HUB_DATA_DIR</key><string>${xml(input.dataDir)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>3</integer>
    <key>Minute</key><integer>30</integer>
  </dict>
  <key>StandardOutPath</key><string>${xml(input.logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(input.logFile)}</string>
</dict>
</plist>
`;
}

function defaults(): PlistInput & { plistPath: string; domain: string } {
  const repo = path.resolve(PACKAGE_DIR, '..', '..');
  // The worktree's stable link (.local/node -> node-v22.x), so updating Node doesn't break the service.
  const linked = path.join(repo, '.local', 'node', 'bin', 'node');
  const node = fs.existsSync(linked) ? linked : process.execPath;
  const nodeDir = path.dirname(node);
  return {
    node,
    packageDir: PACKAGE_DIR,
    logFile: path.join(repo, '.local', 'logs', 'hub-helper.log'),
    // git and gh for approved Codex actions, ffmpeg for waveforms: launchd's own PATH has none of Homebrew.
    path: [nodeDir, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    plistPath: path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`),
    domain: `gui/${process.getuid?.() ?? 501}`,
  };
}

function launchctl(args: string[]): { ok: boolean; output: string } {
  try {
    return { ok: true, output: execFileSync('/bin/launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

function backupPaths() {
  const repo = path.resolve(PACKAGE_DIR, '..', '..');
  const { domain } = defaults();
  return {
    domain,
    plistPath: path.join(os.homedir(), 'Library', 'LaunchAgents', `${BACKUP_LABEL}.plist`),
    script: path.join(PACKAGE_DIR, 'scripts', 'backup-db.sh'),
    logFile: path.join(repo, '.local', 'logs', 'backup.log'),
    dataDir: process.env.HUB_DATA_DIR ?? path.join(os.homedir(), '.agent-hub'),
  };
}

function status(label = LABEL, plistPath = defaults().plistPath): string {
  const { domain } = defaults();
  const printed = launchctl(['print', `${domain}/${label}`]);
  if (!printed.ok) {
    return fs.existsSync(plistPath) ? `installed (${plistPath}) but not loaded` : 'not installed';
  }
  const state = /^\s*state = (.+)$/m.exec(printed.output)?.[1] ?? 'unknown';
  const pid = /^\s*pid = (\d+)$/m.exec(printed.output)?.[1];
  const lastExit = /^\s*last exit code = (.+)$/m.exec(printed.output)?.[1];
  return `loaded: ${state}${pid ? `, pid ${pid}` : ''}${lastExit ? `, last exit ${lastExit}` : ''}`;
}

async function run(): Promise<void> {
  const settings = defaults();
  const command = process.argv[2];
  if (process.platform !== 'darwin') {
    throw new Error('launchd is macOS only');
  }
  switch (command) {
    case 'status':
      console.log(status());
      return;
    case 'print':
      process.stdout.write(plist(settings));
      return;
    case 'install': {
      const loaded = launchctl(['print', `${settings.domain}/${LABEL}`]).ok;
      if (!loaded && (await portInUse(Number(process.env.HUB_PORT ?? 3100)))) {
        throw new Error('something already listens on port 3100 (a hub-helper started by hand?). Stop it first, then install.');
      }
      if (loaded) {
        launchctl(['bootout', `${settings.domain}/${LABEL}`]);
      }
      fs.mkdirSync(path.dirname(settings.plistPath), { recursive: true });
      fs.mkdirSync(path.dirname(settings.logFile), { recursive: true });
      fs.writeFileSync(settings.plistPath, plist(settings), { mode: 0o644 });
      const booted = launchctl(['bootstrap', settings.domain, settings.plistPath]);
      if (!booted.ok) {
        throw new Error(`launchctl bootstrap failed: ${booted.output.trim()}`);
      }
      console.log(`installed ${settings.plistPath}\n${status()}\nlog: ${settings.logFile}`);
      return;
    }
    case 'uninstall': {
      launchctl(['bootout', `${settings.domain}/${LABEL}`]);
      if (fs.existsSync(settings.plistPath)) {
        fs.rmSync(settings.plistPath);
      }
      console.log(`uninstalled; ${status()}`);
      return;
    }
    case 'backup-install': {
      const backup = backupPaths();
      launchctl(['bootout', `${backup.domain}/${BACKUP_LABEL}`]);
      fs.mkdirSync(path.dirname(backup.plistPath), { recursive: true });
      fs.mkdirSync(path.dirname(backup.logFile), { recursive: true });
      fs.writeFileSync(backup.plistPath, backupPlist(backup), { mode: 0o644 });
      const booted = launchctl(['bootstrap', backup.domain, backup.plistPath]);
      if (!booted.ok) {
        throw new Error(`launchctl bootstrap failed: ${booted.output.trim()}`);
      }
      console.log(`installed ${backup.plistPath} (nightly at 03:30)\n${status(BACKUP_LABEL, backup.plistPath)}\nlog: ${backup.logFile}`);
      return;
    }
    case 'backup-uninstall': {
      const backup = backupPaths();
      launchctl(['bootout', `${backup.domain}/${BACKUP_LABEL}`]);
      if (fs.existsSync(backup.plistPath)) {
        fs.rmSync(backup.plistPath);
      }
      console.log(`uninstalled; ${status(BACKUP_LABEL, backup.plistPath)}`);
      return;
    }
    case 'backup-status': {
      const backup = backupPaths();
      console.log(status(BACKUP_LABEL, backup.plistPath));
      return;
    }
    case 'backup-run': {
      const backup = backupPaths();
      process.stdout.write(execFileSync('/bin/sh', [backup.script], { encoding: 'utf8', env: { ...process.env, HUB_DATA_DIR: backup.dataDir } }));
      return;
    }
    default:
      console.error('usage: service status|install|uninstall|print|backup-install|backup-uninstall|backup-status|backup-run');
      process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('src', 'service.ts'))) {
  run().catch((error: unknown) => {
    console.error(`service: ${(error as Error).message}`);
    process.exit(1);
  });
}
