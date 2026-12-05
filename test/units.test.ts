import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AutoReplier } from "../src/autoreply.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { esc, renderHeader, splitHtml, topicName } from "../src/formatting.js";
import { KeyedMutex } from "../src/mutex.js";
import { SessionStore, newSession } from "../src/store.js";
import { BASE_ENV } from "./fakes.js";

describe("formatting", () => {
  it("splits escaped text without breaking entities", () => {
    const text = esc("<".repeat(3000)); // 12000 chars of "&lt;"
    const chunks = splitHtml(text, 4096);
    expect(chunks.every((c) => c.length <= 4096)).toBe(true);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((c) => c.startsWith("&lt;") && c.endsWith("&lt;"))).toBe(true);
  });

  it("prefers newline boundaries", () => {
    expect(splitHtml(`${"a".repeat(3000)}\n${"b".repeat(3000)}`, 4096)).toEqual(["a".repeat(3000), "b".repeat(3000)]);
  });

  it("escapes the header and keeps V2Board fields", () => {
    const html = renderHeader(
      { email: "x<y>@z", data: { Plan: "Pro", UsedTraffic: "1G", AllTraffic: "10G", "a<b": "c" } },
      "Bob & Co",
      "w",
      "s",
    );
    expect(html).toContain("x&lt;y&gt;@z");
    expect(html).toContain("Bob &amp; Co");
    expect(html).toContain("1G / 10G");
    expect(html).toContain("a&lt;b");
  });

  it("builds topic names with fallback and limit", () => {
    expect(topicName("", "session_123456")).toBe("访客 123456");
    expect([...topicName("x".repeat(300), "s")].length).toBe(128);
  });
});

describe("AutoReplier", () => {
  it("applies a per-session cooldown", () => {
    const r = new AutoReplier({ "你好|Hello": "hi" }, 60);
    expect(r.match("s1", "HELLO there", 0)).toBe("hi");
    expect(r.match("s1", "你好", 30)).toBeUndefined();
    expect(r.match("s2", "你好", 30)).toBe("hi");
    expect(r.match("s1", "你好", 61)).toBe("hi");
    expect(r.match("s1", "nothing", 200)).toBeUndefined();
  });
});

describe("config", () => {
  it("reads the original YAML format", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cfg-"));
    const file = path.join(dir, "config.yml");
    writeFileSync(
      file,
      [
        'bot: {token: "1:a", groupId: -100}',
        "crisp: {id: i, key: k, website: w}",
        "autoreply:",
        '  "在吗|你好": "欢迎"',
        'openai: {apiKey: sk, payload: "be nice"}',
      ].join("\n"),
    );
    const cfg = loadConfig(file, {});
    expect(cfg.bot.groupId).toBe(-100);
    expect(cfg.autoreply.rules).toEqual({ "在吗|你好": "欢迎" });
    expect(cfg.openai.apiKey).toBe("sk");
    expect(cfg.openai.payload).toBe("be nice");
    expect(cfg.openai.defaultEnabled).toBe(false);
  });

  it("applies env overrides including the old compose AUTOREPLY format", () => {
    const cfg = loadConfig(undefined, {
      ...BASE_ENV,
      BOT_ADMINS: "1, 2",
      AUTOREPLY: "\\0  '在吗|你好' : '欢迎'\n\\0  'k1|k2' : 'A'",
      OPENAI_DEFAULT_ENABLED: "true",
    });
    expect(cfg.bot.admins).toEqual([1, 2]);
    expect(cfg.autoreply.rules).toEqual({ "在吗|你好": "欢迎", "k1|k2": "A" });
    expect(cfg.openai.defaultEnabled).toBe(true);
  });

  it("lists every validation problem", () => {
    expect(() => loadConfig(undefined, { BOT_GROUPID: "5", CONFIG_FILE: "missing.yml" })).toThrow(ConfigError);
    try {
      loadConfig(undefined, { BOT_GROUPID: "5", CONFIG_FILE: "missing.yml" });
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain("BOT_TOKEN");
      expect(message).toContain("negative");
      expect(message).toContain("CRISP_KEY");
    }
  });
});

describe("SessionStore", () => {
  it("round-trips and keeps topic ids unique", () => {
    const store = new SessionStore(":memory:");
    store.save(newSession("a", 10, { nickname: "A" }));
    store.save(newSession("b", 10, { nickname: "B" }));
    expect(store.get("a")).toBeUndefined();
    expect(store.getByTopic(10)?.sessionId).toBe("b");
    store.update("b", { aiEnabled: true, topicClosed: true });
    const s = store.get("b")!;
    expect(s.aiEnabled && s.topicClosed).toBe(true);
    expect(store.idleSince(s.lastActivity + 1).map((x) => x.sessionId)).toEqual(["b"]);
  });

  it("persists to disk and reopens", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "db-"));
    const file = path.join(dir, "sessions.sqlite3");
    const first = new SessionStore(file);
    first.save(newSession("py", 7, { headerMessageId: 8, aiEnabled: true }));
    first.close(); // the store holds the file exclusively while open
    const reopened = new SessionStore(file).getByTopic(7)!;
    expect(reopened).toMatchObject({ sessionId: "py", headerMessageId: 8, aiEnabled: true, topicClosed: false });
  });
});

describe("KeyedMutex", () => {
  it("serializes per key in arrival order and runs keys in parallel", async () => {
    const mutex = new KeyedMutex();
    const order: string[] = [];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await Promise.all([
      mutex.run("a", async () => { await sleep(20); order.push("a1"); }),
      mutex.run("a", async () => { order.push("a2"); }),
      mutex.run("b", async () => { order.push("b1"); }),
    ]);
    expect(order).toEqual(["b1", "a1", "a2"]);
  });
});

describe("SessionStore delivery records", () => {
  it("tracks forwarded fingerprints and prunes old ones", async () => {
    const { SessionStore } = await import("../src/store.js");
    const store = new SessionStore(":memory:");
    store.markForwarded("s", [1, 2, 2]);
    expect(store.wasForwarded("s", 2)).toBe(true);
    expect(store.wasForwarded("other", 2)).toBe(false);
    expect(store.pruneForwarded(Date.now() / 1000 + 1)).toBe(2);
    expect(store.wasForwarded("s", 1)).toBe(false);
    store.setMeta("k", "v");
    expect(store.getMeta("k")).toBe("v");
  });
});

describe("visitor links (M1)", () => {
  it("escapes quotes so a URL cannot break out of the href", async () => {
    const { esc, visitorLink } = await import("../src/formatting.js");
    expect(esc('a"b')).toBe("a&quot;b");
    const html = visitorLink('https://evil.example/x" onclick="y', "invoice.pdf");
    expect(html).not.toContain('" onclick');
    expect(html).toContain("（来自 evil.example）");
  });

  it("never links non-http URLs", async () => {
    const { visitorLink } = await import("../src/formatting.js");
    for (const url of ["javascript:alert(1)", "tg://resolve?domain=x", "data:text/html,hi", "not a url"]) {
      expect(visitorLink(url, "f")).not.toContain("<a ");
    }
  });
});

describe("header fields (M6)", () => {
  it("shows only the configured visitor details", () => {
    const meta = { email: "a@b.c", phone: "123", data: { Plan: "Pro" } };
    const html = renderHeader(meta, "n", "w", "s", ["phone"]);
    expect(html).toContain("123");
    expect(html).not.toContain("a@b.c");
    expect(html).not.toContain("Pro");
  });

  it("rejects unknown fields and bad numbers in config", () => {
    expect(() => loadConfig(undefined, { ...BASE_ENV, BOT_HEADER_FIELDS: "email,password" })).toThrow(/password/);
    expect(() => loadConfig(undefined, { ...BASE_ENV, OPENAI_TIMEOUT: "abc" })).toThrow(/openai.timeout/);
    expect(loadConfig(undefined, BASE_ENV).openai.mode).toBe("draft");
  });
});

describe("AccessControl (M2)", () => {
  it("defaults to group admins, refreshes on a miss, and fails closed", async () => {
    const { AccessControl } = await import("../src/access.js");
    let t = 0;
    let admins = [{ user: { id: 1, is_bot: false } }, { user: { id: 99, is_bot: true } }];
    let calls = 0;
    const api = {
      getChatAdministrators: async () => {
        calls++;
        return admins;
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const access = new AccessControl(api as any, -100, { admins: [], allowAllMembers: false }, () => t);
    expect(await access.allowed({ userId: 1 })).toBe(true);
    expect(await access.allowed({ userId: 2 })).toBe(false);
    expect(await access.allowed({ userId: 99, isBot: true })).toBe(false);
    expect(await access.allowed({ senderChatId: -100 })).toBe(true); // anonymous admin
    expect(calls).toBe(1); // the miss for user 2 came too soon to refresh

    admins = [...admins, { user: { id: 2, is_bot: false } }]; // promoted
    t = 61_000;
    expect(await access.allowed({ userId: 2 })).toBe(true);

    const cold = new AccessControl({ getChatAdministrators: async () => { throw new Error("down"); } } as never, -100, {
      admins: [],
      allowAllMembers: false,
    });
    expect(await cold.allowed({ userId: 1 })).toBe(false);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const listed = new AccessControl(api as any, -100, { admins: [7], allowAllMembers: false });
    expect(await listed.allowed({ userId: 7 })).toBe(true);
    expect(await listed.allowed({ userId: 1 })).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const open = new AccessControl(api as any, -100, { admins: [], allowAllMembers: true });
    expect(await open.allowed({ userId: 12345 })).toBe(true);
  });
});

describe("toCrispMarkdown (L6)", () => {
  it("converts Telegram formatting to Crisp Markdown", async () => {
    const { toCrispMarkdown } = await import("../src/markdown.js");
    const text = "Hi bold and link, run npm ci";
    expect(
      toCrispMarkdown(text, [
        { type: "bold", offset: 3, length: 5 }, // "bold " (trailing space is moved out)
        { type: "text_link", offset: 12, length: 4, url: "https://x.example/a" },
        { type: "code", offset: 22, length: 6 },
      ]),
    ).toBe("Hi **bold** and [link](https://x.example/a), run `npm ci`");
  });

  it("nests entities and leaves unsupported ones as plain text", async () => {
    const { toCrispMarkdown } = await import("../src/markdown.js");
    expect(
      toCrispMarkdown("abc", [
        { type: "bold", offset: 0, length: 3 },
        { type: "italic", offset: 0, length: 3 },
        { type: "underline", offset: 1, length: 1 },
      ]),
    ).toBe("***abc***");
    expect(toCrispMarkdown("x = 1", [{ type: "pre", offset: 0, length: 5, language: "js" }])).toBe("```js\nx = 1\n```");
    expect(toCrispMarkdown("plain")).toBe("plain");
    expect(toCrispMarkdown("wiki", [{ type: "text_link", offset: 0, length: 4, url: "https://w.example/A_(b)" }])).toBe(
      "[wiki](https://w.example/A_%28b%29)",
    );
  });
});

describe("SessionStore schema and backups (L9)", () => {
  it("records the schema version and refuses a newer database", async () => {
    const { SessionStore, SCHEMA_VERSION, SchemaVersionError } = await import("../src/store.js");
    const { DatabaseSync } = await import("node:sqlite");
    const dir = mkdtempSync(path.join(tmpdir(), "db-"));
    const file = path.join(dir, "s.sqlite3");
    const store = new SessionStore(file);
    expect(store.schemaVersion).toBe(SCHEMA_VERSION);
    store.close();

    const raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    raw.close();
    expect(() => new SessionStore(file)).toThrow(SchemaVersionError);
  });

  it("writes consistent daily backups and keeps only the newest", async () => {
    const { SessionStore, newSession } = await import("../src/store.js");
    const { existsSync, readdirSync } = await import("node:fs");
    const dir = mkdtempSync(path.join(tmpdir(), "bk-"));
    const store = new SessionStore(path.join(dir, "s.sqlite3"));
    store.save(newSession("s1", 5));
    const backups = path.join(dir, "backups");
    for (let day = 1; day <= 4; day++) store.backup(backups, 2, new Date(`2026-12-0${day}T12:00:00Z`));
    store.backup(backups, 2, new Date("2026-12-04T18:00:00Z")); // same day again: overwritten
    expect(readdirSync(backups).sort()).toEqual(["sessions-2026-12-03.sqlite3", "sessions-2026-12-04.sqlite3"]);
    const copy = new SessionStore(path.join(backups, "sessions-2026-12-04.sqlite3"));
    expect(copy.get("s1")?.topicId).toBe(5);
    copy.close();
    store.close();
    expect(existsSync(path.join(backups, "sessions-2026-12-01.sqlite3"))).toBe(false);
  });
});

describe("config numbers (L8)", () => {
  it("rejects negative and malformed values", () => {
    expect(() => loadConfig(undefined, { ...BASE_ENV, AUTOREPLY_COOLDOWN: "-1" })).toThrow(/cooldown/);
    expect(() => loadConfig(undefined, { ...BASE_ENV, SESSION_EXPIRE_DAYS: "x" })).toThrow(/sessionExpireDays/);
    expect(() => loadConfig(undefined, { ...BASE_ENV, LOG_LEVEL: "loud" })).toThrow(/logLevel/);
    expect(() => loadConfig(undefined, { ...BASE_ENV, EASYIMAGES_API_URL: "ftp://x" })).toThrow(/apiUrl/);
  });
});

describe("forceIPv4 config", () => {
  it("reads the option from YAML and the environment", () => {
    expect(loadConfig(undefined, BASE_ENV).bot.forceIPv4).toBe(false);
    expect(loadConfig(undefined, { ...BASE_ENV, BOT_FORCE_IPV4: "true" }).bot.forceIPv4).toBe(true);
    const dir = mkdtempSync(path.join(tmpdir(), "cfg-"));
    const file = path.join(dir, "config.yml");
    writeFileSync(file, 'bot: {token: "1:a", groupId: -100, forceIPv4: true}\ncrisp: {id: i, key: k, website: w}\n');
    expect(loadConfig(file, {}).bot.forceIPv4).toBe(true);
  });
});

describe("single instance and timezone", () => {
  it("refuses to open a database another copy of the bot is using", async () => {
    const { SessionStore, DatabaseLockedError } = await import("../src/store.js");
    const file = path.join(mkdtempSync(path.join(tmpdir(), "lock-")), "s.sqlite3");
    const first = new SessionStore(file);
    expect(() => new SessionStore(file)).toThrow(DatabaseLockedError);
    first.save((await import("../src/store.js")).newSession("s", 1)); // the first copy keeps working
    first.close();
    const again = new SessionStore(file); // free once the first copy is gone
    expect(again.get("s")?.topicId).toBe(1);
    again.close();
  }, 15_000);

  it("validates the timezone", () => {
    expect(loadConfig(undefined, { ...BASE_ENV, APP_TIMEZONE: "Asia/Shanghai" }).app.timezone).toBe("Asia/Shanghai");
    expect(() => loadConfig(undefined, { ...BASE_ENV, APP_TIMEZONE: "Mars/Base" })).toThrow(/timezone/);
    expect(loadConfig(undefined, BASE_ENV).app.timezone).toBe("");
  });
});
