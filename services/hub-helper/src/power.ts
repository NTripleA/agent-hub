/**
 * What the Mac's power situation means for phone approvals (BUILD-PLAN.md section 18).
 *
 * Keep-awake (`caffeinate -i`) only stops idle sleep. Closing the lid still
 * sleeps the Mac unless it's on power with an external display (macOS's
 * clamshell mode); on battery it always sleeps. A sleeping Mac answers
 * nothing: no hub page, no approvals, no Telegram pings.
 */
import { execFile } from 'node:child_process';

import type { PowerState } from './contract.js';

const run = (file: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(file, args, { timeout: 5000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => resolve(error ? '' : String(stdout)));
});

export type PowerReadings = { batt: string; clamshell: string; displaysJson: string };

export function parsePower(readings: PowerReadings, keepAwakeActive: boolean, now = Date.now()): PowerState {
  const source = /Now drawing from 'AC Power'/.test(readings.batt) ? 'ac' : /Now drawing from 'Battery Power'/.test(readings.batt) ? 'battery' : 'unknown';
  const percent = /(\d{1,3})%/.exec(readings.batt);
  const lid = /"AppleClamshellState" = (Yes|No)/.exec(readings.clamshell);
  let externalDisplays: number | null = null;
  try {
    const parsed = JSON.parse(readings.displaysJson) as { SPDisplaysDataType?: Array<{ spdisplays_ndrvs?: Array<{ spdisplays_connection_type?: string }> }> };
    externalDisplays = (parsed.SPDisplaysDataType ?? []).flatMap((gpu) => gpu.spdisplays_ndrvs ?? [])
      .filter((display) => display.spdisplays_connection_type !== 'spdisplays_internal').length;
  } catch {
    externalDisplays = null;
  }
  const lidCloseSleeps = source === 'battery' ? true : source === 'ac' && externalDisplays !== null ? externalDisplays === 0 : null;
  const lidClosed = lid ? lid[1] === 'Yes' : null;
  let verdict: string;
  if (source === 'battery') {
    verdict = 'On battery: closing the lid puts the Mac to sleep, and phone approvals stop until it wakes.';
  } else if (lidCloseSleeps === true) {
    verdict = 'On power without an external display: closing the lid puts the Mac to sleep.';
  } else if (lidCloseSleeps === false) {
    verdict = lidClosed ? 'Lid closed on power with an external display: the Mac stays awake.' : 'On power with an external display: the lid can close and the Mac stays awake.';
  } else {
    verdict = 'Couldn\'t read the power state.';
  }
  if (!keepAwakeActive) {
    verdict += ' Keep-awake is off, so it can also sleep when idle.';
  }
  return {
    source, batteryPercent: percent ? Number(percent[1]) : null, lidClosed, externalDisplays, keepAwakeActive, lidCloseSleeps,
    verdict, checkedAt: new Date(now).toISOString(),
  };
}

/** Reads the power state, at most every 30 s. */
export class PowerService {
  private cache: { at: number; value: PowerState } | null = null;

  constructor(private readonly keepAwakeActive: () => boolean, private readonly read: () => Promise<PowerReadings> = readPower) {}

  async state(): Promise<PowerState> {
    if (this.cache && Date.now() - this.cache.at < 30_000) {
      return { ...this.cache.value, keepAwakeActive: this.keepAwakeActive() };
    }
    const value = parsePower(await this.read(), this.keepAwakeActive());
    this.cache = { at: Date.now(), value };
    return value;
  }
}

export async function readPower(): Promise<PowerReadings> {
  const [batt, clamshell, displaysJson] = await Promise.all([
    run('/usr/bin/pmset', ['-g', 'batt']),
    run('/usr/sbin/ioreg', ['-r', '-k', 'AppleClamshellState', '-d', '4']),
    run('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json']),
  ]);
  return { batt, clamshell, displaysJson };
}
