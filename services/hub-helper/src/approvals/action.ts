import { createHash } from 'node:crypto';

/**
 * Which input fields make two tool calls "the same action" for a one-shot
 * grant. After a resume Claude often re-asks with cosmetic fields reworded
 * (a Bash `description`, a `timeout`); those must not defeat the grant, while
 * anything that changes what actually happens must. Tools not listed compare
 * their whole input.
 */
const IDENTIFYING_FIELDS: Record<string, string[]> = {
  Bash: ['command', 'run_in_background'],
  Write: ['file_path', 'content'],
  Edit: ['file_path', 'old_string', 'new_string', 'replace_all'],
  MultiEdit: ['file_path', 'edits'],
  NotebookEdit: ['notebook_path', 'cell_id', 'new_source', 'cell_type', 'edit_mode'],
  WebFetch: ['url'],
};

/** JSON with object keys sorted at every level, so equal values serialize equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function identifyingInput(toolName: string, input: unknown): unknown {
  const fields = IDENTIFYING_FIELDS[toolName];
  if (!fields || !input || typeof input !== 'object') {
    return input;
  }
  const source = input as Record<string, unknown>;
  // A field that is absent and one that is false/empty mean the same call.
  return Object.fromEntries(fields.flatMap((field) => {
    const value = source[field];
    return value === undefined || value === false || value === '' ? [] : [[field, value]];
  }));
}

/** Hash that two calls share exactly when they are the same action. */
export function actionHash(toolName: string, input: unknown): string {
  return createHash('sha256').update(`${toolName}\n${canonicalJson(identifyingInput(toolName, input))}`).digest('hex');
}

/** One line describing the action, for the inbox (never sent to Telegram, D4). */
export function summarizeAction(toolName: string, input: unknown): string {
  const source = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (toolName === 'Bash' && typeof source.command === 'string') {
    return source.command;
  }
  if (typeof source.file_path === 'string') {
    return `${toolName} ${source.file_path}`;
  }
  if (typeof source.url === 'string') {
    return `${toolName} ${source.url}`;
  }
  const json = canonicalJson(input);
  return `${toolName} ${json.length > 200 ? `${json.slice(0, 197)}…` : json}`;
}
