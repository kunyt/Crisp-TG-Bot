/**
 * SQLite mapping between Crisp conversations and Telegram topics (built-in node:sqlite).
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Session {
  sessionId: string;
  topicId: number;
  headerMessageId: number | null;
  nickname: string;
  aiEnabled: boolean;
  topicClosed: boolean;
  createdAt: number;
  lastActivity: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id        TEXT PRIMARY KEY,
    topic_id          INTEGER NOT NULL,
    header_message_id INTEGER,
    nickname          TEXT NOT NULL DEFAULT '',
    ai_enabled        INTEGER NOT NULL DEFAULT 0,
    topic_closed      INTEGER NOT NULL DEFAULT 0,
    created_at        REAL NOT NULL,
    last_activity     REAL NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_topic ON sessions(topic_id);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
-- Visitor messages already delivered to Telegram (dedupes live events and catch-up replays).
CREATE TABLE IF NOT EXISTS forwarded (
    session_id  TEXT NOT NULL,
    fingerprint INTEGER NOT NULL,
    ts          REAL NOT NULL,
    PRIMARY KEY (session_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_forwarded_ts ON forwarded(ts);
-- AI answers waiting for an operator to approve them.
CREATE TABLE IF NOT EXISTS drafts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    text       TEXT NOT NULL,
    created_at REAL NOT NULL
);
`;

/** Version of SCHEMA, stored in `PRAGMA user_version`. Bump it and add a migration on changes. */
export const SCHEMA_VERSION = 1;

export class SchemaVersionError extends Error {
  override name = "SchemaVersionError";
}

/** Another process (a second copy of the bot) has the database open. */
export class DatabaseLockedError extends Error {
  override name = "DatabaseLockedError";
}

const COLUMNS = {
  sessionId: "session_id",
  topicId: "topic_id",
  headerMessageId: "header_message_id",
  nickname: "nickname",
  aiEnabled: "ai_enabled",
  topicClosed: "topic_closed",
  createdAt: "created_at",
  lastActivity: "last_activity",
} as const satisfies Record<keyof Session, string>;

type Row = Record<string, unknown>;

const now = () => Date.now() / 1000; // stored in seconds

function fromRow(row: Row): Session {
  return {
    sessionId: String(row.session_id),
    topicId: Number(row.topic_id),
    headerMessageId: row.header_message_id == null ? null : Number(row.header_message_id),
    nickname: String(row.nickname ?? ""),
    aiEnabled: Boolean(row.ai_enabled),
    topicClosed: Boolean(row.topic_closed),
    createdAt: Number(row.created_at),
    lastActivity: Number(row.last_activity),
  };
}

const toSql = (v: unknown) => (typeof v === "boolean" ? Number(v) : (v as string | number | null));

export class SessionStore {
  private db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file, { timeout: 2000 });
    try {
      this.db.exec("PRAGMA journal_mode=WAL");
      if (file !== ":memory:") {
        // Hold the database exclusively for the life of the process: a second copy of the bot
        // on the same data would forward every visitor message twice, so it must not start.
        this.db.exec("PRAGMA locking_mode=EXCLUSIVE");
        this.db.exec("BEGIN IMMEDIATE; COMMIT");
      }
    } catch (err) {
      this.db.close();
      if (err instanceof Error && /locked|busy/i.test(err.message)) {
        throw new DatabaseLockedError(
          `${file} is in use by another process: is a second copy of the bot running? (${err.message})`,
        );
      }
      throw err;
    }
    this.migrate();
  }

  private migrate(): void {
    const version = Number((this.db.prepare("PRAGMA user_version").get() as Row).user_version);
    if (version > SCHEMA_VERSION) {
      // E.g. after rolling back to an older release: refuse rather than corrupt newer data.
      throw new SchemaVersionError(
        `the database was written by a newer version of this bot (schema ${version}, this version knows ${SCHEMA_VERSION}); ` +
          "upgrade the bot or restore a backup",
      );
    }
    // Version 0 = created before versioning; every statement in SCHEMA is idempotent.
    this.db.exec(SCHEMA);
    // Future migrations: if (version < 2) { ... }
    if (version !== SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  get schemaVersion(): number {
    return Number((this.db.prepare("PRAGMA user_version").get() as Row).user_version);
  }

  /**
   * Write a consistent copy of the database (safe while it is in use, unlike copying the file in
   * WAL mode) into `dir` as sessions-YYYY-MM-DD.sqlite3, keeping the newest `keep` copies.
   */
  backup(dir: string, keep = 7, date = new Date()): string {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `sessions-${date.toISOString().slice(0, 10)}.sqlite3`);
    if (existsSync(file)) rmSync(file); // VACUUM INTO refuses to overwrite
    this.db.prepare("VACUUM INTO ?").run(file);
    const old = readdirSync(dir)
      .filter((name) => /^sessions-\d{4}-\d{2}-\d{2}\.sqlite3$/.test(name))
      .sort()
      .reverse()
      .slice(keep);
    for (const name of old) rmSync(path.join(dir, name));
    return file;
  }

  close(): void {
    this.db.close();
  }

  get(sessionId: string): Session | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  getByTopic(topicId: number): Session | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE topic_id = ?").get(topicId) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  save(s: Session): void {
    s.createdAt ||= now();
    s.lastActivity ||= now();
    // A topic id can only belong to one conversation.
    this.db.prepare("DELETE FROM sessions WHERE topic_id = ? AND session_id != ?").run(s.topicId, s.sessionId);
    const cols = Object.values(COLUMNS);
    this.db
      .prepare(`INSERT OR REPLACE INTO sessions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...(Object.keys(COLUMNS) as (keyof Session)[]).map((k) => toSql(s[k])));
  }

  update(sessionId: string, fields: Partial<Omit<Session, "sessionId">>): void {
    const entries = Object.entries(fields) as [keyof Session, unknown][];
    if (!entries.length) return;
    const assignments = entries.map(([k]) => `${COLUMNS[k]} = ?`).join(", ");
    this.db
      .prepare(`UPDATE sessions SET ${assignments} WHERE session_id = ?`)
      .run(...entries.map(([, v]) => toSql(v)), sessionId);
  }

  touch(sessionId: string): void {
    this.update(sessionId, { lastActivity: now() });
  }

  delete(sessionId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
  }

  idleSince(before: number): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE last_activity < ?").all(before) as Row[]).map(fromRow);
  }

  count(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as Row).n);
  }

  // ------------------------------------------------------------------ delivery tracking

  wasForwarded(sessionId: string, fingerprint: number): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM forwarded WHERE session_id = ? AND fingerprint = ?").get(sessionId, fingerprint),
    );
  }

  markForwarded(sessionId: string, fingerprints: number[]): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO forwarded (session_id, fingerprint, ts) VALUES (?, ?, ?)");
    for (const fingerprint of fingerprints) insert.run(sessionId, fingerprint, now());
  }

  /** Drop delivery records older than `before` (seconds). */
  pruneForwarded(before: number): number {
    return Number(this.db.prepare("DELETE FROM forwarded WHERE ts < ?").run(before).changes);
  }

  // ------------------------------------------------------------------ AI drafts

  addDraft(sessionId: string, text: string): number {
    const result = this.db
      .prepare("INSERT INTO drafts (session_id, text, created_at) VALUES (?, ?, ?)")
      .run(sessionId, text, now());
    return Number(result.lastInsertRowid);
  }

  getDraft(id: number): { id: number; sessionId: string; text: string } | undefined {
    const row = this.db.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as Row | undefined;
    return row ? { id: Number(row.id), sessionId: String(row.session_id), text: String(row.text) } : undefined;
  }

  /** Remove a draft; false if it was already gone (handled by someone else). */
  takeDraft(id: number): boolean {
    return Number(this.db.prepare("DELETE FROM drafts WHERE id = ?").run(id).changes) > 0;
  }

  pruneDrafts(before: number): number {
    return Number(this.db.prepare("DELETE FROM drafts WHERE created_at < ?").run(before).changes);
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as Row | undefined;
    return row ? String(row.value) : undefined;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }
}

export function newSession(sessionId: string, topicId: number, init: Partial<Session> = {}): Session {
  return {
    sessionId,
    topicId,
    headerMessageId: null,
    nickname: "",
    aiEnabled: false,
    topicClosed: false,
    createdAt: 0,
    lastActivity: 0,
    ...init,
  };
}
