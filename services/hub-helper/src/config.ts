import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import { z } from 'zod';

/** The hub-helper package directory (holds `.env`, `migrations/`). */
export const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function expandHome(value: string): string {
  return value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

const schema = z.object({
  HUB_HOST: z.string().default('127.0.0.1').refine((host) => LOOPBACK_HOSTS.has(host), {
    message: 'HUB_HOST must be a loopback address; reach it from the phone through `tailscale serve`, never a public bind',
  }),
  HUB_PORT: z.coerce.number().int().min(1).max(65535).default(3100),
  HUB_DATA_DIR: z.string().default('~/.agent-hub').transform(expandHome),
  CLOUDCLI_URL: z.string().url().default('http://127.0.0.1:3001'),
  CLOUDCLI_ENV_PATH: z.string().min(1, 'CLOUDCLI_ENV_PATH is required: the path of the .env the running CloudCLI uses').transform(expandHome),
  HUB_OWNER_TAILSCALE_LOGIN: z.string().optional(),
  HUB_PUBLIC_URL: z.string().url().optional(),
  HUB_ALLOWED_ORIGINS: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  /** The built hub-ui. Defaults to this checkout's `apps/hub-ui/out`. */
  HUB_UI_DIR: z.string().optional().transform((value) => (value ? expandHome(value) : undefined)),
});

export type HubConfig = {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  cloudcliUrl: string;
  cloudcliEnvPath: string;
  ownerTailscaleLogin: string | null;
  publicUrl: string | null;
  /** Origins allowed to make mutating requests and open the event socket. */
  allowedOrigins: string[];
  telegram: { botToken: string; chatId: string } | null;
  uiDir: string;
};

/**
 * Reads `services/hub-helper/.env` (gitignored) plus the process environment
 * (which wins) and validates it. Throws with every problem listed.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, envFile = path.join(PACKAGE_DIR, '.env')): HubConfig {
  const fromFile = fs.existsSync(envFile) ? dotenv.parse(fs.readFileSync(envFile)) : {};
  const parsed = schema.safeParse({ ...fromFile, ...pickDefined(env) });
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`).join('\n');
    throw new Error(`hub-helper configuration is invalid:\n${problems}`);
  }
  const value = parsed.data;
  if (!path.isAbsolute(value.CLOUDCLI_ENV_PATH)) {
    throw new Error('hub-helper configuration is invalid:\n  - CLOUDCLI_ENV_PATH: must be an absolute path');
  }
  const ownOrigins = [`http://127.0.0.1:${value.HUB_PORT}`, `http://localhost:${value.HUB_PORT}`];
  const publicOrigin = value.HUB_PUBLIC_URL ? new URL(value.HUB_PUBLIC_URL).origin : null;
  const extraOrigins = (value.HUB_ALLOWED_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
  return {
    host: value.HUB_HOST,
    port: value.HUB_PORT,
    dataDir: value.HUB_DATA_DIR,
    dbPath: path.join(value.HUB_DATA_DIR, 'hub.db'),
    cloudcliUrl: value.CLOUDCLI_URL.replace(/\/$/, ''),
    cloudcliEnvPath: value.CLOUDCLI_ENV_PATH,
    ownerTailscaleLogin: value.HUB_OWNER_TAILSCALE_LOGIN ?? null,
    publicUrl: value.HUB_PUBLIC_URL ?? null,
    allowedOrigins: [...new Set([...ownOrigins, ...(publicOrigin ? [publicOrigin] : []), ...extraOrigins])],
    telegram: value.TELEGRAM_BOT_TOKEN && value.TELEGRAM_CHAT_ID
      ? { botToken: value.TELEGRAM_BOT_TOKEN, chatId: value.TELEGRAM_CHAT_ID }
      : null,
    uiDir: value.HUB_UI_DIR ?? path.resolve(PACKAGE_DIR, '..', '..', 'apps', 'hub-ui', 'out'),
  };
}

function pickDefined(env: NodeJS.ProcessEnv): Record<string, string> {
  const keys = Object.keys(schema.shape);
  return Object.fromEntries(keys.flatMap((key) => (env[key] !== undefined ? [[key, env[key] as string]] : [])));
}
