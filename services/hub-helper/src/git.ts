/**
 * The git steps the hub does for Codex workers. Codex's sandbox makes `.git`
 * read-only (seen live in M4: "Operation not permitted" on .git/refs), so a
 * Codex worker can edit files but can't create the card's branch or commit.
 * The hub does both, locally, on the card's branch only. Pushing stays a gated
 * action that waits for you (D2).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const run = (folder: string, args: string[]): string => execFileSync('git', args, {
  cwd: folder, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
}).trim();

const failure = (error: unknown): string => {
  const stderr = (error as { stderr?: string }).stderr?.toString().trim();
  return stderr || (error as Error).message;
};

export function isRepo(folder: string): boolean {
  return fs.existsSync(path.join(folder, '.git'));
}

export function currentBranch(folder: string): string | null {
  try {
    return run(folder, ['rev-parse', '--abbrev-ref', 'HEAD']);
  } catch {
    return null;
  }
}

/** Puts the folder on `branch`, creating it from the current branch if needed. Throws with git's own words. */
export function switchTo(folder: string, branch: string): void {
  if (currentBranch(folder) === branch) {
    return;
  }
  let exists = true;
  try {
    run(folder, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  } catch {
    exists = false;
  }
  try {
    run(folder, exists ? ['switch', branch] : ['switch', '-c', branch]);
  } catch (error) {
    throw new Error(`git couldn't switch to ${branch}: ${failure(error)}`);
  }
}

/** Commits everything in the folder, if anything changed, on `branch` only. Returns the commit's short hash, or null. */
export function commitAll(folder: string, branch: string, message: string): string | null {
  const on = currentBranch(folder);
  if (on !== branch) {
    throw new Error(`the folder is on ${on ?? 'no branch'}, not ${branch}; the hub didn't commit`);
  }
  try {
    if (!run(folder, ['status', '--porcelain'])) {
      return null;
    }
    run(folder, ['add', '-A']);
    run(folder, ['commit', '-q', '-m', message]);
    return run(folder, ['rev-parse', '--short', 'HEAD']);
  } catch (error) {
    throw new Error(`git couldn't commit: ${failure(error)}`);
  }
}
