/**
 * SQLite mapping between Crisp conversations and Telegram topics (built-in node:sqlite).
 */
import { mkdirSync } from "node:fs";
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
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec(SCHEMA);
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
