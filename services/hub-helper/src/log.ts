/**
 * JSON-lines logger with redaction. Tokens, secrets and auth headers must
 * never reach a log line, whatever object they are nested in.
 */

const SECRET_KEY = /authorization|token|secret|password|cookie|api[-_]?key/i;
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
// No word boundary: the token sits inside Telegram's URL as `bot<digits>:<secret>`.
const TELEGRAM_BOT = /(?<![0-9])\d{6,}:[A-Za-z0-9_-]{30,}/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

/** Returns a deep copy of `value` with secrets replaced by `[redacted]`. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    return '[depth]';
  }
  if (typeof value === 'string') {
    return value.replace(JWT, '[redacted]').replace(TELEGRAM_BOT, '[redacted]').replace(BEARER, 'Bearer [redacted]');
  }
  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message, depth + 1) };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) && item !== null && item !== undefined && typeof item !== 'boolean' ? '[redacted]' : redact(item, depth + 1),
    ]));
  }
  return value;
}

type Level = 'debug' | 'info' | 'warn' | 'error';

export type Logger = Record<Level, (message: string, fields?: Record<string, unknown>) => void>;

export function createLogger(write: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): Logger {
  const emit = (level: Level) => (message: string, fields: Record<string, unknown> = {}) => {
    write(JSON.stringify({ at: new Date().toISOString(), level, message: redact(message), ...(redact(fields) as object) }));
  };
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
}
