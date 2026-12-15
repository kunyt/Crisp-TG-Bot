import { inspect } from "node:util";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: string): void {
  threshold = LEVELS[(level.toLowerCase() as Level)] ?? (level.toLowerCase() === "warning" ? LEVELS.warn : LEVELS.info);
}

/** Configured tokens and keys; removed from everything that is logged. */
let secrets: string[] = [];

export function setLogSecrets(values: (string | undefined)[]): void {
  secrets = values.filter((v): v is string => v !== undefined && v.length >= 6).sort((a, b) => b.length - a.length);
}

/** Telegram puts the bot token into every request URL, and network errors quote that URL. */
export function redact(text: string): string {
  for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
  return text.replace(/\bbot\d+:[\w-]+/g, "bot[redacted]");
}

/** Errors are logged as their stack and cause only: their other fields can hold visitor messages. */
function detail(arg: unknown): string {
  if (!(arg instanceof Error)) return typeof arg === "string" ? arg : inspect(arg, { depth: 3 });
  const inner = arg.cause ?? (arg as { error?: unknown }).error;
  return `${arg.stack ?? arg.message}${inner === undefined ? "" : `\n  caused by: ${describeError(inner)}`}`;
}

function write(level: Level, scope: string, message: string, args: unknown[]): void {
  if (LEVELS[level] < threshold) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${scope}: ${message}`;
  const text = redact([line, ...args.map(detail)].join(" "));
  (level === "error" || level === "warn" ? console.error : console.log)(text);
}

export function createLogger(scope: string) {
  return {
    debug: (msg: string, ...args: unknown[]) => write("debug", scope, msg, args),
    info: (msg: string, ...args: unknown[]) => write("info", scope, msg, args),
    warn: (msg: string, ...args: unknown[]) => write("warn", scope, msg, args),
    error: (msg: string, ...args: unknown[]) => write("error", scope, msg, args),
  };
}

export type Logger = ReturnType<typeof createLogger>;

/** Readable one-line description of anything thrown (Error, Crisp rejection object, ...). */
export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; code?: unknown; data?: { message?: unknown } };
    const detail = e.data?.message ?? e.message;
    return e.code ? `${String(detail)} (HTTP ${String(e.code)})` : String(detail ?? JSON.stringify(err));
  }
  return String(err);
}
