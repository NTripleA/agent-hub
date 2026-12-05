/**
 * How hub-helper authenticates to CloudCLI (BUILD-PLAN.md D3).
 *
 * CloudCLI accepts only its own JWTs on the routes and socket hub-helper
 * needs. hub-helper creates short-lived ones with CloudCLI's signing secret,
 * read at startup from CloudCLI's own files: the `.env` the running CloudCLI
 * uses, then (unless that sets JWT_SECRET) the database it names, opened
 * read-only. The secret is never copied into hub-helper's config, tokens live
 * only in memory, and neither ever reaches a log line (see log.ts).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

/** A startup failure that names the step, so the operator knows what to fix. */
export class StartupError extends Error {
  constructor(readonly step: string, message: string) {
    super(`[${step}] ${message}`);
    this.name = 'StartupError';
  }
}

/**
 * Parses a `.env` file exactly the way CloudCLI's `server/load-env.ts` does:
 * `KEY=value` lines, `#` comments, no quote stripping, the first `=` splits.
 * Matching it matters: hub-helper must resolve the same database CloudCLI uses.
 */
export function parseCloudCliEnv(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const [key, ...rest] = trimmed.split('=');
    if (key && rest.length > 0 && values[key] === undefined) {
      values[key] = rest.join('=').trim();
    }
  }
  return values;
}

export type CloudCliIdentity = {
  /** Kept private to this module's closures; never logged or returned by an API. */
  readonly sign: (payload: Record<string, unknown>) => string;
  userId: number;
  username: string;
  secretSource: 'env' | 'database';
  /** CLAUDE_TOOL_APPROVAL_TIMEOUT_MS as CloudCLI's .env sets it, or null when unset. */
  approvalTimeoutMs: number | null;
  /**
   * HUB_MCP_TOKEN from CloudCLI's .env. Agents read it from their environment (CloudCLI's), so that file is its
   * one home; hub-helper reads it from there too instead of keeping a copy.
   */
  hubMcpToken: string | null;
  envPath: string;
  envModifiedAt: number;
  /** CloudCLI's database, opened read-only when hub-helper needs a fact the API doesn't give (signing secret, transcript paths). */
  dbPath: string;
};

const base64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

function hs256Signer(secret: string) {
  const key = Buffer.from(secret, 'utf8');
  return (payload: Record<string, unknown>): string => {
    const head = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = base64url(JSON.stringify(payload));
    const signature = createHmac('sha256', key).update(`${head}.${body}`).digest('base64url');
    return `${head}.${body}.${signature}`;
  };
}

/** Verifies an HS256 token against `secret`. Used by the tests only. */
export function verifyHs256(token: string, secret: string): Record<string, unknown> | null {
  const [head, body, signature] = token.split('.');
  if (!head || !body || !signature) {
    return null;
  }
  const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
}

/**
 * Reads CloudCLI's .env and signing secret and the user CloudCLI's tokens
 * name. Throws StartupError naming the failed step.
 */
export function loadCloudCliIdentity(envPath: string): CloudCliIdentity {
  let content: string;
  let envModifiedAt: number;
  try {
    content = fs.readFileSync(envPath, 'utf8');
    envModifiedAt = fs.statSync(envPath).mtimeMs;
  } catch (error) {
    throw new StartupError('cloudcli-env', `cannot read CloudCLI's .env at ${envPath}: ${(error as Error).message}`);
  }
  const env = parseCloudCliEnv(content);

  const timeoutRaw = env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS;
  const approvalTimeoutMs = timeoutRaw && Number.parseInt(timeoutRaw, 10) > 0 ? Number.parseInt(timeoutRaw, 10) : null;

  const rawDbPath = env.DATABASE_PATH || path.join(os.homedir(), '.cloudcli', 'auth.db');
  const dbPath = path.isAbsolute(rawDbPath) ? rawDbPath : path.resolve(path.dirname(envPath), rawDbPath);

  let database: Database.Database;
  try {
    database = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new StartupError('cloudcli-database', `cannot open CloudCLI's database read-only at ${dbPath}: ${(error as Error).message}`);
  }

  try {
    let secret = env.JWT_SECRET || '';
    let secretSource: CloudCliIdentity['secretSource'] = 'env';
    if (!secret) {
      const row = database.prepare("SELECT value FROM app_config WHERE key = 'jwt_secret'").get() as { value?: string } | undefined;
      secret = row?.value ?? '';
      secretSource = 'database';
    }
    if (!secret) {
      throw new StartupError('cloudcli-secret', 'CloudCLI has no signing secret yet (JWT_SECRET unset and app_config.jwt_secret empty). Start CloudCLI once and create its account.');
    }
    const user = database.prepare('SELECT id, username FROM users WHERE is_active = 1 ORDER BY id LIMIT 1').get() as
      { id: number; username: string } | undefined;
    if (!user) {
      throw new StartupError('cloudcli-user', 'CloudCLI has no active user. Create the account in CloudCLI first.');
    }
    return {
      sign: hs256Signer(secret),
      userId: user.id,
      username: user.username,
      secretSource,
      approvalTimeoutMs,
      hubMcpToken: env.HUB_MCP_TOKEN && env.HUB_MCP_TOKEN.length >= 32 ? env.HUB_MCP_TOKEN : null,
      envPath,
      envModifiedAt,
      dbPath,
    };
  } catch (error) {
    if (error instanceof StartupError) {
      throw error;
    }
    throw new StartupError('cloudcli-database', `cannot read CloudCLI's database: ${(error as Error).message}`);
  } finally {
    database.close();
  }
}

const TOKEN_LIFETIME_S = 15 * 60;
const RENEW_BEFORE_S = 60;

/**
 * Hands out a CloudCLI token on demand: created only when first asked for,
 * kept in memory, replaced a minute before it expires.
 */
export class CloudCliTokens {
  private current: { token: string; expiresAt: number } | null = null;

  constructor(private readonly identity: CloudCliIdentity, private readonly clock: () => number = Date.now) {}

  get(): string {
    const nowS = Math.floor(this.clock() / 1000);
    if (!this.current || this.current.expiresAt - RENEW_BEFORE_S <= nowS) {
      const token = this.identity.sign({
        userId: this.identity.userId,
        username: this.identity.username,
        iat: nowS,
        exp: nowS + TOKEN_LIFETIME_S,
      });
      this.current = { token, expiresAt: nowS + TOKEN_LIFETIME_S };
    }
    return this.current.token;
  }
}
