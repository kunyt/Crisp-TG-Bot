const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: string): void {
  threshold = LEVELS[(level.toLowerCase() as Level)] ?? (level.toLowerCase() === "warning" ? LEVELS.warn : LEVELS.info);
}

function write(level: Level, scope: string, message: string, args: unknown[]): void {
  if (LEVELS[level] < threshold) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${scope}: ${message}`;
  (level === "error" || level === "warn" ? console.error : console.log)(line, ...args);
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
