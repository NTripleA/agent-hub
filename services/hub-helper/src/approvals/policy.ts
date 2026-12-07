/**
 * What the hub decides about a Claude permission prompt by itself:
 *
 * - "Always allow" rules (in one chat, or in every hub chat). A rule is a
 *   Claude permission rule such as `Bash(git diff:*)` or `Edit(//dir/**)`;
 *   the hub stores it, answers matching prompts itself, and sends the rules
 *   with every message so Claude doesn't ask in the first place.
 * - "Auto · hub checks" mode: the hub allows a prompt unless it's gated.
 *
 * Gated (always asks, never remembered): pushes and pull requests, publishing,
 * installs and package runners, network and remote tools, sudo and system
 * changes, history-destroying git commands, inline code (`python -c`, `sh -c`,
 * `$(...)`), and changing files outside the chat's folder.
 *
 * This judges commands by their text. A script the agent wrote and then runs
 * (`node build.js`) can do anything; so can an oddly written command. It cuts
 * down on prompts; it is not a security boundary.
 */
import path from 'node:path';

export type PromptFacts = { toolName: string; input: unknown; folder: string | null };

/** The text inside a `$(`/`<(`/`(` opened just before `index`, up to its matching `)`, or null when it never closes. */
function balanced(command: string, index: number): { inner: string; end: number } | null {
  let depth = 1;
  let quote: '"' | "'" | null = null;
  for (let at = index; at < command.length; at += 1) {
    const char = command[at]!;
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (char === '\\' && quote === '"') {
        at += 1;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '\\') {
      at += 1;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        return { inner: command.slice(index, at), end: at };
      }
    }
  }
  return null;
}

/** Shell words that shape a command (`for`, `do`, `if`…) rather than run one. */
const STRUCTURE = new Set(['then', 'else', 'elif', 'do', 'if', 'while', 'until', '!', '{', 'time']);
const ENDINGS = new Set(['done', 'fi', 'esac', '}']);

/**
 * One shell command line split into the simple commands it runs (`a && b | c` gives three), with what's inside
 * `$(...)`, backticks, `(...)` and loops checked as commands too, heredoc bodies read as data, and `>` targets
 * listed. Null when it can't be read safely (an unclosed quote, `case`, a heredoc body that runs `$(...)`).
 */
export function splitShell(command: string): { commands: string[][]; redirects: string[] } | null {
  const commands: string[][] = [];
  const redirects: string[] = [];
  let current: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  let redirectNext = false;
  let heredoc: { delimiter: string; strip: boolean; literal: boolean } | null = null;
  let heredocNext: { strip: boolean } | null = null;
  const nested = (inner: string): boolean => {
    const parsed = splitShell(inner);
    if (!parsed) {
      return false;
    }
    commands.push(...parsed.commands);
    redirects.push(...parsed.redirects);
    return true;
  };
  const endWord = () => {
    if (inWord) {
      if (heredocNext) {
        heredoc = { delimiter: word, strip: heredocNext.strip, literal: false };
        heredocNext = null;
      } else if (redirectNext) {
        redirects.push(word);
        redirectNext = false;
      } else {
        current.push(word);
      }
    }
    word = '';
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (current.length > 0) {
      commands.push(current);
    }
    current = [];
  };
  let quotedDelimiter = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (quote === '"' && char === '`') {
        const close = command.indexOf('`', index + 1);
        if (close === -1 || !nested(command.slice(index + 1, close))) {
          return null;
        }
        index = close;
      } else if (quote === '"' && char === '$' && command[index + 1] === '(') {
        const found = balanced(command, index + 2);
        if (!found || !nested(found.inner)) {
          return null;
        }
        word += '$(…)';
        index = found.end;
      } else if (quote === '"' && char === '\\' && index + 1 < command.length) {
        word += command[++index];
      } else {
        word += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      if (heredocNext) {
        quotedDelimiter = true;
      }
      continue;
    }
    if (char === '\\' && index + 1 < command.length) {
      const next = command[++index]!;
      if (next !== '\n') {
        word += next;
        inWord = true;
      }
      continue;
    }
    if (char === '`') {
      const close = command.indexOf('`', index + 1);
      if (close === -1 || !nested(command.slice(index + 1, close))) {
        return null;
      }
      word += '$(…)';
      inWord = true;
      index = close;
      continue;
    }
    if ((char === '$' || char === '<' || char === '>') && command[index + 1] === '(') {
      const found = balanced(command, index + 2);
      if (!found || !nested(found.inner)) {
        return null;
      }
      word += '$(…)';
      inWord = true;
      index = found.end;
      continue;
    }
    if (char === '(' && !inWord) {
      // A subshell: its commands count like any others.
      const found = balanced(command, index + 1);
      if (!found || !nested(found.inner)) {
        return null;
      }
      index = found.end;
      continue;
    }
    if (char === ' ' || char === '\t') {
      endWord();
      continue;
    }
    if (char === '\n') {
      endCommand();
      if (heredoc) {
        // The body, up to the delimiter line, is data; unquoted, `$(...)` in it would still run.
        const { delimiter, strip } = heredoc as { delimiter: string; strip: boolean };
        const literal = quotedDelimiter;
        heredoc = null;
        quotedDelimiter = false;
        let lineStart = index + 1;
        let closed = false;
        while (lineStart <= command.length) {
          const lineEnd = command.indexOf('\n', lineStart);
          const line = command.slice(lineStart, lineEnd === -1 ? command.length : lineEnd);
          if ((strip ? line.replace(/^\t+/, '') : line) === delimiter) {
            index = lineEnd === -1 ? command.length : lineEnd;
            closed = true;
            break;
          }
          if (!literal && (line.includes('$(') || line.includes('`'))) {
            return null;
          }
          if (lineEnd === -1) {
            break;
          }
          lineStart = lineEnd + 1;
        }
        if (!closed) {
          return null;
        }
      }
      continue;
    }
    if (char === ';' || char === '|' || char === '&') {
      endCommand();
      if ((char === '|' || char === '&' || char === ';') && command[index + 1] === char) {
        index += 1;
      }
      continue;
    }
    if (char === '<' && command[index + 1] === '<' && command[index + 2] !== '<') {
      endWord();
      index += 1;
      const strip = command[index + 1] === '-';
      if (strip) {
        index += 1;
      }
      heredocNext = { strip };
      quotedDelimiter = false;
      continue;
    }
    if (char === '>' || char === '<') {
      // `2>&1`, `>/dev/null`, `> file`, `>> file`, `<<< text`: the file written is what matters.
      if (inWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      } else {
        endWord();
      }
      if (command[index + 1] === '>' || (char === '<' && command[index + 1] === '<')) {
        index += 1;
        if (command[index + 1] === '<') {
          index += 1;
        }
      }
      if (command[index + 1] === '&') {
        index += 1;
        while (index + 1 < command.length && /[\d-]/.test(command[index + 1]!)) {
          index += 1;
        }
        continue;
      }
      if (char === '>') {
        redirectNext = true;
      } else {
        // Input (a file or a here-string): read-only; skip it.
        while (command[index + 1] === ' ') {
          index += 1;
        }
        if (command[index + 1] === '"' || command[index + 1] === "'") {
          const close = command.indexOf(command[index + 1]!, index + 2);
          index = close === -1 ? command.length : close;
        } else {
          while (index + 1 < command.length && !/[\s;|&]/.test(command[index + 1]!)) {
            index += 1;
          }
        }
      }
      continue;
    }
    if (char === ')' && !inWord) {
      return null; // a `)` with no `(`: a `case` pattern, or something the hub can't follow
    }
    word += char;
    inWord = true;
  }
  if (quote || heredocNext) {
    return null;
  }
  endCommand();
  if (heredoc) {
    return null; // a heredoc with no body
  }
  const cleaned: string[][] = [];
  for (const raw of commands) {
    let argv = raw;
    // Shell structure: `for x in …` runs nothing itself; `do`, `then`, `if`… lead into the command after them.
    while (argv.length > 0 && STRUCTURE.has(argv[0]!)) {
      argv = argv.slice(1);
    }
    if (argv.length === 0 || ENDINGS.has(argv[0]!) || (argv[0] === 'for' && argv.includes('in')) || argv[0] === 'for') {
      continue;
    }
    if (argv[0] === 'case' || argv[0] === 'select' || argv[0] === 'function') {
      return null;
    }
    // Leading `VAR=value` assignments aren't the command.
    let start = 0;
    while (start < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[start]!)) {
      start += 1;
    }
    if (start < argv.length) {
      cleaned.push(argv.slice(start));
    }
  }
  return { commands: cleaned, redirects };
}

/** Tools whose second word picks what they do: their rules include it (`git diff`, `npm test`), never just `git`. */
const TWO_WORD = new Set(['git', 'npm', 'pnpm', 'yarn', 'bun', 'gh', 'docker', 'cargo', 'go', 'uv', 'pip', 'pip3', 'brew', 'kubectl', 'make', 'swift',
  'xcodebuild', 'deno', 'poetry', 'tailscale', 'launchctl', 'defaults', 'security', 'systemctl', 'apt', 'apt-get', 'conda', 'mamba', 'terraform']);

const program = (argv: string[]) => path.basename(argv[0]!);

/** The prefix a rule names for one command: `git diff`, `npm run`, `ls`. */
export function commandPrefix(argv: string[]): string {
  const name = program(argv);
  if (TWO_WORD.has(name)) {
    const sub = argv.slice(1).find((arg) => !arg.startsWith('-'));
    return sub ? `${name} ${sub}` : name;
  }
  return name;
}

const NETWORK = new Set(['curl', 'wget', 'scp', 'sftp', 'ssh', 'rsync', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'http', 'https', 'xh', 'aws', 'gcloud', 'gsutil',
  'az', 'vercel', 'netlify', 'fly', 'flyctl', 'firebase', 'heroku', 'rclone', 'tailscale', 'socat', 'mail', 'sendmail', 'open', 'osascript']);
const SYSTEM = new Set(['sudo', 'su', 'doas', 'launchctl', 'security', 'defaults', 'crontab', 'shutdown', 'reboot', 'halt', 'killall', 'pkill', 'kill',
  'diskutil', 'mount', 'umount', 'systemsetup', 'networksetup', 'scutil', 'spctl', 'csrutil', 'pmset', 'chflags', 'dscl', 'passwd', 'eval', 'exec', 'source', '.',
  'xargs', 'env', 'nohup', 'time', 'watch', 'timeout', 'parallel']);
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'pipx']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh']);
const INLINE = new Map([['python', ['-c']], ['python3', ['-c']], ['node', ['-e', '--eval', '-p', '--print']], ['ruby', ['-e']], ['perl', ['-e', '-E']],
  ['php', ['-r']], ['deno', ['eval']], ['bun', ['-e', '--eval']], ['osascript', ['-e']], ['swift', ['-e']]]);
const WRITES_FILES = new Set(['rm', 'rmdir', 'mv', 'cp', 'ln', 'chmod', 'chown', 'touch', 'mkdir', 'tee', 'dd', 'truncate', 'install', 'unlink', 'shred', 'trash',
  'sed', 'perl', 'patch', 'tar', 'unzip', 'ditto']);

/** Is `target` (relative to `cwd`, the folder unless a `cd` moved it) inside the chat's folder? */
function insideFolder(target: string, folder: string | null, cwd: string | null = folder): boolean {
  if (!folder || !cwd) {
    return false;
  }
  if (target === '/dev/null' || target.startsWith('/dev/fd/') || target === '/dev/stdout' || target === '/dev/stderr') {
    return true;
  }
  // `~`, `$VAR` and `$(…)` paths can point anywhere: count them as outside.
  if (target.startsWith('~') || target.includes('$') || target.includes('`')) {
    return false;
  }
  const resolved = path.resolve(cwd, target);
  return resolved === folder || resolved.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);
}

/** Why one simple command always needs you, or null when the hub may allow it. */
export function gatedCommand(argv: string[], folder: string | null, cwd: string | null = folder): string | null {
  if (argv[0]!.includes('$')) {
    return 'runs a command named by a variable';
  }
  const name = program(argv);
  const [, sub, sub2] = argv;
  const args = argv.slice(1);
  if (name === 'git') {
    const verb = args.find((arg) => !arg.startsWith('-')) ?? '';
    if (verb === 'push') {
      return 'pushes';
    }
    if ((verb === 'reset' && args.includes('--hard')) || (verb === 'clean' && args.some((arg) => /^-[a-z]*f/.test(arg)))
      || (verb === 'branch' && args.some((arg) => arg === '-D' || arg === '--delete')) || (verb === 'stash' && args.some((arg) => arg === 'drop' || arg === 'clear'))
      || ((verb === 'checkout' || verb === 'restore') && args.some((arg) => arg === '.' || arg === '--')) || verb === 'filter-branch' || verb === 'filter-repo'
      || (verb === 'config' && args.includes('--global')) || (verb === 'remote' && args.some((arg) => arg === 'add' || arg === 'set-url'))
      || verb === 'send-email' || verb === 'daemon') {
      return 'can lose work or change git settings';
    }
    return null;
  }
  if (name === 'gh') {
    const readOnly = (sub === 'pr' || sub === 'issue' || sub === 'run' || sub === 'repo' || sub === 'release' || sub === 'workflow')
      && ['view', 'list', 'status', 'diff', 'checks'].includes(sub2 ?? '');
    const apiRead = sub === 'api' && !args.some((arg) => /^(-X|--method|-f|-F|--field|--raw-field|--input)/.test(arg));
    return readOnly || apiRead || sub === 'auth' && sub2 === 'status' ? null : 'acts on GitHub';
  }
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(name)) {
    const verb = args.find((arg) => !arg.startsWith('-')) ?? '';
    if (['install', 'i', 'add', 'ci', 'update', 'up', 'upgrade', 'remove', 'rm', 'uninstall', 'publish', 'link', 'dlx', 'exec', 'x', 'create', 'init', 'login',
      'adduser', 'unpublish', 'deprecate', 'dist-tag', 'owner', 'token', 'config', 'set'].includes(verb)) {
      return verb === 'publish' ? 'publishes' : 'installs or runs packages';
    }
    if (name === 'yarn' && verb === '') {
      return 'installs packages';
    }
    return null;
  }
  if (['pip', 'pip3', 'uv', 'poetry', 'conda', 'mamba', 'gem', 'brew', 'cargo', 'go', 'apt', 'apt-get', 'port', 'composer', 'mix', 'swift'].includes(name)) {
    const verb = args.find((arg) => !arg.startsWith('-')) ?? '';
    const installs = ['install', 'add', 'uninstall', 'remove', 'upgrade', 'update', 'get', 'publish', 'sync', 'tap', 'link', 'reinstall', 'login', 'run', 'tool'];
    if (name === 'go' && verb === 'run') {
      return null;
    }
    if (name === 'cargo' && ['build', 'test', 'check', 'clippy', 'fmt', 'doc', 'run', 'bench', 'tree', 'metadata'].includes(verb)) {
      return null;
    }
    if (name === 'swift' && ['build', 'test', 'package'].includes(verb)) {
      return null;
    }
    return installs.includes(verb) || (name === 'uv' && verb === 'pip') ? 'installs or publishes packages' : null;
  }
  if (name === 'docker' || name === 'podman') {
    return ['ps', 'images', 'logs', 'inspect', 'version', 'info'].includes(sub ?? '') ? null : 'runs containers or images';
  }
  if (NETWORK.has(name)) {
    return 'reaches the network or other machines';
  }
  if (SYSTEM.has(name)) {
    return 'changes the system or runs another command the hub can’t see';
  }
  if (RUNNERS.has(name)) {
    return 'downloads and runs a package';
  }
  if (SHELLS.has(name) && args.some((arg) => arg === '-c' || /^-[a-z]*c/.test(arg))) {
    return 'runs inline shell code';
  }
  const inline = INLINE.get(name) ?? (/^python3?(\.\d+)?$/.test(name) ? ['-c'] : undefined);
  // `python3 - <<EOF`, `node -`, `bash -s`: a script from stdin is inline code too.
  if (inline && args.some((arg) => inline.includes(arg) || arg === '-' || (SHELLS.has(name) && arg === '-s'))) {
    return 'runs inline code';
  }
  if (SHELLS.has(name) && args.length === 0) {
    return 'runs shell code from its input';
  }
  if (WRITES_FILES.has(name)) {
    const paths = args.filter((arg) => !arg.startsWith('-') && !(name === 'sed' && !arg.includes('/')) && !(name === 'chmod' && /^[0-7+=ugoarwx,-]+$/.test(arg)));
    if (name === 'sed' && !args.some((arg) => arg === '-i' || arg.startsWith('-i'))) {
      return null;
    }
    if (paths.some((target) => !insideFolder(target, folder, cwd))) {
      return 'changes files outside the folder';
    }
    if (name === 'rm' && paths.some((target) => target === '/' || target === '*' || target === '.' || target === '~')) {
      return 'deletes broadly';
    }
  }
  return null;
}

const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS']);
const SAFE_TOOLS = new Set(['TodoWrite', 'Task', 'Agent', 'WebSearch', 'BashOutput', 'KillShell', 'KillBash', 'TaskOutput', 'TaskStop', 'Skill', 'ToolSearch']);
/** Prompts that are really questions for you: never answered by the hub, never remembered. */
const NEEDS_YOU = new Set(['AskUserQuestion', 'ExitPlanMode', 'McpElicitation']);

function fileOf(input: unknown): string | null {
  const record = (input ?? {}) as Record<string, unknown>;
  const value = record.file_path ?? record.notebook_path ?? record.path;
  return typeof value === 'string' ? value : null;
}

const literal = (value: string) => value.replace(/[\\*?[\]{}!]/g, (char) => `\\${char}`);

/** The Claude rules that would let this prompt through, or a reason none should be offered. */
export function rulesFor(facts: PromptFacts): { rules: string[] } | { gated: string } {
  const { toolName, input, folder } = facts;
  if (NEEDS_YOU.has(toolName)) {
    return { gated: 'it’s a question for you, not an action' };
  }
  if (toolName === 'Bash') {
    const command = typeof (input as { command?: unknown })?.command === 'string' ? (input as { command: string }).command : '';
    const parsed = splitShell(command);
    if (!parsed || parsed.commands.length === 0) {
      return { gated: 'the command uses shell features the hub can’t check' };
    }
    // Follow `cd`, so `cd /elsewhere && rm -rf x` is judged where it runs. A `cd` the hub can't follow (`cd -`, `cd $X`) leaves it unknown.
    let cwd: string | null = folder;
    for (const argv of parsed.commands) {
      if (program(argv) === 'cd') {
        const target = argv[1];
        cwd = cwd && target && !target.startsWith('~') && target !== '-' && !target.includes('$') ? path.resolve(cwd, target) : null;
        continue;
      }
      const reason = gatedCommand(argv, folder, cwd);
      if (reason) {
        return { gated: `\`${commandPrefix(argv)}\` ${reason}` };
      }
    }
    if (parsed.redirects.some((target) => !insideFolder(target, folder, cwd))) {
      return { gated: 'it writes to a file outside the folder' };
    }
    return { rules: [...new Set(parsed.commands.map((argv) => `Bash(${commandPrefix(argv)}:*)`))] };
  }
  if (FILE_TOOLS.has(toolName) || READ_TOOLS.has(toolName)) {
    const file = fileOf(input);
    const kind = FILE_TOOLS.has(toolName) ? 'Edit' : 'Read';
    if (!file || !path.isAbsolute(file)) {
      return kind === 'Read' && folder ? { rules: [`Read(/${literal(folder)}/**)`] } : { gated: 'no file path to remember' };
    }
    const dir = toolName === 'Glob' || toolName === 'Grep' || toolName === 'LS' ? file : path.dirname(file);
    if (dir === '/' || dir === path.dirname(dir)) {
      return { gated: 'it would cover the whole disk' };
    }
    return { rules: [`${kind}(/${literal(dir)}/**)`] };
  }
  if (toolName === 'WebFetch') {
    const url = (input as { url?: unknown })?.url;
    try {
      return { rules: [`WebFetch(domain:${new URL(String(url)).hostname})`] };
    } catch {
      return { gated: 'no address to remember' };
    }
  }
  if (toolName.startsWith('mcp__') || SAFE_TOOLS.has(toolName)) {
    return { rules: [toolName] };
  }
  return { gated: `${toolName} isn’t a tool the hub remembers` };
}

/** Does one stored rule cover a needed rule? Path rules cover everything below them. */
function covers(stored: string, needed: string): boolean {
  if (stored === needed) {
    return true;
  }
  const pathRule = /^(Edit|Read)\((.+)\/\*\*\)$/;
  const have = pathRule.exec(stored);
  const want = pathRule.exec(needed);
  if (have && want && (have[1] === want[1] || (have[1] === 'Edit' && want[1] === 'Read'))) {
    return want[2] === have[2] || want[2]!.startsWith(`${have[2]}/`);
  }
  return false;
}

/** True when the stored rules let this prompt through (every command in it, for Bash). */
export function allowedByRules(facts: PromptFacts, stored: string[]): boolean {
  const needed = rulesFor(facts);
  return 'rules' in needed && needed.rules.length > 0 && needed.rules.every((rule) => stored.some((have) => covers(have, rule)));
}

/**
 * "Auto · hub checks": the hub allows this prompt itself, or says why you're asked. Files inside the chat's folder,
 * reading anywhere in it, and ungated commands are allowed; everything else comes to you.
 */
export function autoDecision(facts: PromptFacts): { allow: true } | { allow: false; reason: string } {
  const { toolName, input, folder } = facts;
  if (NEEDS_YOU.has(toolName)) {
    return { allow: false, reason: 'a question for you' };
  }
  if (toolName === 'Bash') {
    const result = rulesFor(facts);
    return 'gated' in result ? { allow: false, reason: result.gated } : { allow: true };
  }
  if (FILE_TOOLS.has(toolName) || READ_TOOLS.has(toolName)) {
    const file = fileOf(input);
    if (!file) {
      return READ_TOOLS.has(toolName) ? { allow: true } : { allow: false, reason: 'no file path' };
    }
    return insideFolder(file, folder) ? { allow: true } : { allow: false, reason: 'outside the folder' };
  }
  if (SAFE_TOOLS.has(toolName) || toolName.startsWith('mcp__agent-hub__')) {
    return { allow: true };
  }
  return { allow: false, reason: `${toolName} needs you in this mode` };
}
