/**
 * Codex approvals (BUILD-PLAN.md D2): Codex can't be asked live, so it calls
 * `request_approval` with a command and ends its turn; once you approve,
 * hub-helper runs that command itself, once, outside Codex's sandbox.
 *
 * Only these types are ever run, never arbitrary shell:
 *   - `git push [-u|--set-upstream] [remote] [branch | src:dst]`
 *   - `gh pr create` with an allowlist of flags
 *   - a board's registered upload scripts, with plain arguments
 * Commands are split into argv here and run with execFile; nothing goes
 * through a shell, and anything that looks like shell syntax is refused.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class NotApprovableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotApprovableError';
  }
}

export type ApprovableKind = 'git_push' | 'gh_pr_create' | 'upload_script';

export type ApprovableAction = {
  kind: ApprovableKind;
  argv: string[];
  cwd: string;
  /** The command as you'll see it, re-quoted from argv. */
  summary: string;
};

const SHELL_SYNTAX = /[;|&<>`$(){}\\\n\r*?~!#[\]]/;

/**
 * Splits a command line into words. Single and double quotes group words;
 * there is no expansion of any kind. Throws on shell syntax outside quotes
 * and on `$`, backticks or backslashes anywhere, so what you approve reads
 * exactly as what runs.
 */
export function splitCommand(command: string): string[] {
  const words: string[] = [];
  let current = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (const char of command.trim()) {
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (char === '`' || char === '$' || char === '\\') {
        // Literal either way (no shell runs it), but refused so nothing you read looks like an expansion.
        throw new NotApprovableError(`"${char}" is not allowed, even inside quotes`);
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
    } else if (char === ' ' || char === '\t') {
      if (inWord) {
        words.push(current);
        current = '';
        inWord = false;
      }
    } else if (SHELL_SYNTAX.test(char)) {
      throw new NotApprovableError(`shell syntax "${char}" is not allowed; send one plain command`);
    } else {
      current += char;
      inWord = true;
    }
  }
  if (quote) {
    throw new NotApprovableError('unterminated quote');
  }
  if (inWord) {
    words.push(current);
  }
  return words;
}

export function quoteArgv(argv: string[]): string {
  return argv.map((word) => (/^[A-Za-z0-9._\/:=@%+,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`)).join(' ');
}

const REMOTE = /^[A-Za-z0-9._-]+$/;
const REF = /^[A-Za-z0-9._\/-]+$/;

function parseGitPush(args: string[]): void {
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === '-u' || arg === '--set-upstream') {
      continue;
    }
    if (arg.startsWith('-')) {
      throw new NotApprovableError(`git push option ${arg} is not approvable (no force, delete, mirror or other options)`);
    }
    positional.push(arg);
  }
  if (positional.length > 2) {
    throw new NotApprovableError('git push takes at most a remote and one branch');
  }
  const [remote, refspec] = positional;
  if (remote !== undefined && !REMOTE.test(remote)) {
    throw new NotApprovableError(`invalid remote name "${remote}"`);
  }
  if (refspec !== undefined) {
    const sides = refspec.split(':');
    if (sides.length > 2 || sides.some((side) => !REF.test(side) || side.startsWith('-'))) {
      throw new NotApprovableError(`invalid branch "${refspec}" (no "+", deletes or patterns)`);
    }
  }
}

const GH_VALUE_FLAGS = new Set(['--title', '-t', '--body', '-b', '--base', '-B', '--head', '-H', '--reviewer', '-r', '--label', '-l', '--assignee', '-a', '--milestone', '-m']);
const GH_BOOLEAN_FLAGS = new Set(['--draft', '-d', '--fill', '--fill-first']);

function parseGhPrCreate(args: string[]): void {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    const [flag] = arg.split('=');
    if (GH_BOOLEAN_FLAGS.has(arg)) {
      continue;
    }
    if (flag !== undefined && GH_VALUE_FLAGS.has(flag)) {
      if (!arg.includes('=')) {
        if (index + 1 >= args.length) {
          throw new NotApprovableError(`${arg} needs a value`);
        }
        index += 1;
      }
      continue;
    }
    throw new NotApprovableError(`gh pr create option ${arg} is not approvable`);
  }
}

/**
 * Turns a requested command into an approvable action, or throws
 * NotApprovableError explaining why it can't be approved.
 *
 * `uploadScripts` are the board's registered scripts, relative to `cwd`.
 */
export function parseApprovable(command: string, cwd: string, uploadScripts: string[] = []): ApprovableAction {
  const argv = splitCommand(command);
  if (argv.length === 0) {
    throw new NotApprovableError('empty command');
  }
  const [program, sub, sub2, ...rest] = argv;

  if (program === 'git' && sub === 'push') {
    parseGitPush(argv.slice(2));
    return { kind: 'git_push', argv, cwd, summary: quoteArgv(argv) };
  }
  if (program === 'gh' && sub === 'pr' && sub2 === 'create') {
    parseGhPrCreate(rest);
    return { kind: 'gh_pr_create', argv, cwd, summary: quoteArgv(argv) };
  }

  const realCwd = fs.realpathSync(cwd);
  const registered = uploadScripts.flatMap((script) => {
    try {
      const real = fs.realpathSync(path.resolve(realCwd, script));
      return real.startsWith(`${realCwd}${path.sep}`) ? [real] : [];
    } catch {
      return [];
    }
  });
  if (program && registered.length > 0) {
    let resolved: string | null = null;
    try {
      resolved = fs.realpathSync(path.resolve(realCwd, program));
    } catch {
      resolved = null;
    }
    if (resolved && registered.includes(resolved)) {
      if (argv.slice(1).some((arg) => arg.length > 1000)) {
        throw new NotApprovableError('argument too long');
      }
      return { kind: 'upload_script', argv: [resolved, ...argv.slice(1)], cwd: realCwd, summary: quoteArgv(argv) };
    }
  }

  throw new NotApprovableError(
    'only `git push`, `gh pr create` and this board\'s registered upload scripts can be approved; anything else needs a person',
  );
}

export type ApprovableResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  error?: string;
};

const OUTPUT_LIMIT = 4000;
const tail = (text: string) => (text.length > OUTPUT_LIMIT ? `…${text.slice(-OUTPUT_LIMIT)}` : text);

/** Runs an approved action once, without a shell, and returns its trimmed output. */
export function runApprovable(action: ApprovableAction, timeoutMs = 10 * 60_000): Promise<ApprovableResult> {
  const started = Date.now();
  const [file, ...args] = action.argv;
  return new Promise((resolve) => {
    execFile(file as string, args, { cwd: action.cwd, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string }) | null;
        resolve({
          exitCode: failure ? (typeof failure.code === 'number' ? failure.code : null) : 0,
          signal: failure?.signal ?? null,
          stdout: tail(String(stdout)),
          stderr: tail(String(stderr)),
          timedOut: Boolean(failure?.killed && failure.signal === 'SIGTERM'),
          durationMs: Date.now() - started,
          ...(failure && typeof failure.code === 'string' ? { error: `${failure.code}: ${failure.message}` } : {}),
        });
      });
  });
}
