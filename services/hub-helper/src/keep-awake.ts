/**
 * The no-sleep setting (BUILD-PLAN.md M2).
 *
 * While it's on, hub-helper keeps a `caffeinate -i` child, which stops idle
 * sleep, so a phone approval still lands when the Mac has been left alone.
 * `-w <our pid>` ties it to hub-helper: if hub-helper dies, caffeinate exits
 * too. It can't stop a closed lid or a low battery from sleeping the Mac.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';

import type { Logger } from './log.js';

export const KEEP_AWAKE_KEY = 'power.keep_awake';
const CAFFEINATE = '/usr/bin/caffeinate';
const RESTART_MS = 5_000;

export type KeepAwakeState = {
  enabled: boolean;
  /** caffeinate is running right now. */
  active: boolean;
  /** Why it's off although enabled, e.g. not macOS. */
  problem: string | null;
};

type Spawn = (command: string, args: string[]) => ChildProcess;

/** On by default once hub-helper runs as a service (the launchd agent sets HUB_SERVICE=1). */
export function keepAwakeDefault(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HUB_SERVICE === '1';
}

export class KeepAwake {
  private child: ChildProcess | null = null;
  private enabled = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private problem: string | null = null;

  constructor(
    private readonly log: Logger,
    private readonly spawnFn: Spawn = (command, args) => spawn(command, args, { stdio: 'ignore' }),
    private readonly available: () => boolean = () => process.platform === 'darwin' && fs.existsSync(CAFFEINATE),
    private readonly pid = process.pid,
  ) {}

  set(enabled: boolean): KeepAwakeState {
    this.enabled = enabled;
    if (enabled) {
      this.ensure();
    } else {
      this.release();
    }
    return this.state();
  }

  state(): KeepAwakeState {
    return { enabled: this.enabled, active: this.child !== null && this.child.exitCode === null && !this.child.killed, problem: this.problem };
  }

  stop(): void {
    this.enabled = false;
    this.release();
  }

  private ensure(): void {
    if (this.child || !this.enabled) {
      return;
    }
    if (!this.available()) {
      this.problem = 'caffeinate is only available on macOS';
      return;
    }
    this.problem = null;
    const child = this.spawnFn(CAFFEINATE, ['-i', '-w', String(this.pid)]);
    this.child = child;
    child.on('error', (error) => {
      this.problem = `caffeinate failed: ${error.message}`;
      this.log.warn('keep-awake could not start caffeinate', { error: error.message });
    });
    child.on('exit', () => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      if (this.enabled) {
        // Someone killed it; take it back after a pause rather than spinning.
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          this.ensure();
        }, RESTART_MS);
        this.restartTimer.unref();
      }
    });
    this.log.info('keep-awake on: idle sleep is blocked while hub-helper runs');
  }

  private release(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      this.log.info('keep-awake off');
    }
  }
}
