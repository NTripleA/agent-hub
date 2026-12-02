/**
 * Startup checks, separate from main.ts so they can be tested without starting the server.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StartupError, type CloudCliIdentity } from './cloudcli/credentials.js';
import { CloudCliError, type CloudCliRest } from './cloudcli/rest.js';
import type { HubConfig } from './config.js';

const MIN_CLOUDCLI_APPROVAL_TIMEOUT_MS = 60 * 60_000;
const APPROVAL_MARGIN_MINUTES = 30;

/** Fails with a StartupError unless CloudCLI's own approval timeout leaves room for ours (BUILD-PLAN.md section 4). */
export function maxApprovalTimeoutMinutes(identity: Pick<CloudCliIdentity, 'approvalTimeoutMs' | 'envPath'>): number {
  if (identity.approvalTimeoutMs === null || identity.approvalTimeoutMs < MIN_CLOUDCLI_APPROVAL_TIMEOUT_MS) {
    const found = identity.approvalTimeoutMs === null ? 'is not set (CloudCLI then denies after 55 s)' : `is ${identity.approvalTimeoutMs} ms`;
    throw new StartupError('cloudcli-approval-timeout',
      `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS in ${identity.envPath} ${found}. Set it to at least ${MIN_CLOUDCLI_APPROVAL_TIMEOUT_MS} `
      + '(7200000 recommended) and restart CloudCLI, so its own timeout can never fire before hub-helper interrupts.');
  }
  return Math.floor(identity.approvalTimeoutMs / 60_000) - APPROVAL_MARGIN_MINUTES;
}

/** Whether CloudCLI's .env changed after the running CloudCLI started, so it hasn't loaded the change. */
export function cloudCliConfigStale(identity: Pick<CloudCliIdentity, 'envPath'>, markerPath = path.join(os.homedir(), '.cloudcli', 'local-server.json')): boolean | null {
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { updatedAt?: string };
    const startedAt = marker.updatedAt ? Date.parse(marker.updatedAt) : Number.NaN;
    return Number.isFinite(startedAt) ? fs.statSync(identity.envPath).mtimeMs > startedAt : null;
  } catch {
    return null;
  }
}

/** Mints a token and calls one cheap endpoint; refuses to start unless CloudCLI accepts it as the expected user. */
export async function selfTest(rest: Pick<CloudCliRest, 'currentUser'>, identity: Pick<CloudCliIdentity, 'userId'>, config: Pick<HubConfig, 'cloudcliUrl' | 'cloudcliEnvPath'>): Promise<void> {
  try {
    const { user } = await rest.currentUser();
    if (user.id !== identity.userId) {
      throw new StartupError('cloudcli-selftest', `CloudCLI answered as user ${user.id}, expected ${identity.userId}`);
    }
  } catch (error) {
    if (error instanceof StartupError) {
      throw error;
    }
    if (error instanceof CloudCliError && error.status === 0) {
      throw new StartupError('cloudcli-unreachable', `${error.message}. Is CloudCLI running at ${config.cloudcliUrl}?`);
    }
    if (error instanceof CloudCliError && error.status === 401) {
      throw new StartupError('cloudcli-token-rejected',
        `CloudCLI rejected hub-helper's token. Is ${config.cloudcliEnvPath} the .env of the CloudCLI at ${config.cloudcliUrl}?`);
    }
    throw new StartupError('cloudcli-selftest', (error as Error).message);
  }
}
