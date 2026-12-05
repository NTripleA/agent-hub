/**
 * Codex approvals (BUILD-PLAN.md D2): Codex can't be asked live, so it calls
 * `request_approval` with a command and ends its turn; once you approve,
 * hub-helper runs that command itself, once, outside Codex's sandbox.
 *
 * Only these types are ever run, never arbitrary shell:
 *   - `git push [-u|--set-upstream] [remote] [branch | src:dst]`
 *   - `gh pr create` with an allowlist of flags
 *   - a board's registered upload scripts, with plain arguments
 *   - installing dependencies (BUILD-PLAN.md section 12): a structured request,
 *     exact versions only, from which the hub builds the command itself, with
 *     install scripts off unless the request says otherwise (and you see that)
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

export type ApprovableKind = 'git_push' | 'gh_pr_create' | 'upload_script' | 'install_deps';

export type ApprovableAction = {
  kind: ApprovableKind;
  /** The (first) command. For installs with several steps, `steps` has them all. */
  argv: string[];
  cwd: string;
  /** The command as you'll see it, re-quoted from argv. */
  summary: string;
  /** Commands run one after the other; the first failure stops the rest. */
  steps?: string[][];
  /** Lines you must see before approving, e.g. that install scripts will run. */
  notes?: string[];
  manager?: InstallManager;
  packages?: string[];
};

export type InstallManager = 'npm' | 'pnpm' | 'pip' | 'cargo';

export type InstallRequest = {
  manager: InstallManager;
  /** Exact versions: `name@1.2.3` (pip also takes `name==1.2.3`). Empty with fromLockfile: install what the lockfile says. */
  add: string[];
  fromLockfile: boolean;
  /** Run the packages' own install/build scripts. Off unless asked; you see it as a separate line. */
  allowScripts: boolean;
};

const VERSION = String.raw`\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?`;
const NPM_SPEC = new RegExp(String.raw`^(@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*@${VERSION}$`);
const PIP_SPEC = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:==|@)([0-9][0-9A-Za-z.+!-]*)$/;
const CARGO_SPEC = new RegExp(String.raw`^[A-Za-z0-9_-]+@${VERSION}$`);

const LOCKFILES: Record<InstallManager, string[]> = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  pip: ['requirements.txt'],
  cargo: ['Cargo.lock'],
};

/**
 * Builds the install from a structured request. Only exact versions from the registry: no URLs, git, paths or ranges,
 * so what you approve is exactly what gets installed.
 */
export function parseInstall(request: InstallRequest, cwd: string): ApprovableAction {
  const realCwd = fs.realpathSync(cwd);
  const { manager, add, fromLockfile, allowScripts } = request;
  if (add.length === 0 && !fromLockfile) {
    throw new NotApprovableError('name the packages with exact versions (name@1.2.3), or ask to install from the lockfile');
  }
  if (add.length > 20) {
    throw new NotApprovableError('at most 20 packages per request');
  }
  const has = (file: string) => fs.existsSync(path.join(realCwd, file));
  if (fromLockfile && add.length === 0 && !LOCKFILES[manager].some(has)) {
    throw new NotApprovableError(`no ${LOCKFILES[manager].join(' or ')} in the folder to install from`);
  }
  const check = (pattern: RegExp, example: string) => {
    for (const spec of add) {
      if (!pattern.test(spec)) {
        throw new NotApprovableError(`"${spec}" isn't an exact version from the registry; write it like ${example}`);
      }
    }
  };
  const notes: string[] = [];
  let steps: string[][];
  switch (manager) {
    case 'npm': {
      check(NPM_SPEC, 'left-pad@1.3.0');
      const scripts = allowScripts ? [] : ['--ignore-scripts'];
      steps = add.length > 0 ? [['npm', 'install', '--save-exact', ...scripts, ...add]] : [['npm', 'ci', ...scripts]];
      break;
    }
    case 'pnpm': {
      check(NPM_SPEC, 'left-pad@1.3.0');
      const scripts = allowScripts ? [] : ['--ignore-scripts'];
      steps = add.length > 0 ? [['pnpm', 'add', '--save-exact', ...scripts, ...add]] : [['pnpm', 'install', '--frozen-lockfile', ...scripts]];
      break;
    }
    case 'pip': {
      check(PIP_SPEC, 'requests==2.32.3');
      // Into the project's own .venv, never the system Python. Wheels only, unless building from source (which runs code) is allowed.
      const binary = allowScripts ? [] : ['--only-binary=:all:'];
      steps = [];
      if (!has('.venv')) {
        steps.push(['python3', '-m', 'venv', '.venv']);
        notes.push('Creates a .venv folder in the project for these packages.');
      }
      const pip = path.join('.venv', 'bin', 'pip');
      steps.push(add.length > 0
        ? [pip, 'install', ...binary, ...add.map((spec) => spec.replace(PIP_SPEC, '$1==$2'))]
        : [pip, 'install', ...binary, '-r', 'requirements.txt']);
      if (add.length > 0) {
        notes.push('pip doesn\'t record what it installs: the agent should add these lines to requirements.txt.');
      }
      break;
    }
    case 'cargo': {
      check(CARGO_SPEC, 'serde@1.0.210');
      steps = [...add.map((spec) => ['cargo', 'add', spec]), ['cargo', 'fetch']];
      if (allowScripts) {
        notes.push('Cargo runs build scripts when the project builds, not when it fetches; nothing extra runs now.');
      }
      break;
    }
    default:
      throw new NotApprovableError(`unknown package manager ${String(manager)}`);
  }
  if (allowScripts && manager !== 'cargo') {
    notes.unshift(manager === 'pip'
      ? 'Allows building packages from source, which runs their setup code on this Mac.'
      : 'Runs the packages\' install scripts on this Mac (normally turned off).');
  }
  const first = steps[0]!;
  return {
    kind: 'install_deps', argv: first, cwd: realCwd, steps, notes, manager, packages: add,
    summary: steps.map(quoteArgv).join(' && '),
  };
}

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

/** Runs an approved action once, without a shell, and returns its trimmed output. Steps run in order; a failure stops them. */
export async function runApprovable(action: ApprovableAction, timeoutMs = 10 * 60_000): Promise<ApprovableResult> {
  const steps = action.steps && action.steps.length > 0 ? action.steps : [action.argv];
  const started = Date.now();
  let combined: ApprovableResult | null = null;
  for (const argv of steps) {
    const result = await runOne(argv, action.cwd, timeoutMs);
    combined = combined
      ? { ...result, stdout: tail(`${combined.stdout}\n${result.stdout}`), stderr: tail(`${combined.stderr}\n${result.stderr}`), durationMs: Date.now() - started }
      : result;
    if (result.exitCode !== 0) {
      break;
    }
  }
  return combined!;
}

function runOne(argv: string[], cwd: string, timeoutMs: number): Promise<ApprovableResult> {
  const started = Date.now();
  const [file, ...args] = argv;
  return new Promise((resolve) => {
    execFile(file as string, args, { cwd, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env: process.env },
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
