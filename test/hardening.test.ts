/** Regression tests for the pre-production review (docs/AUDIT.md, sections 九 and 十). */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { autoRetry } from "@grammyjs/auto-retry";
import { run } from "@grammyjs/runner";
import { Bot } from "grammy";
import { expect, it, vi } from "vitest";
import { renderHeader, splitHtml, visitorLink } from "../src/formatting.js";
import { createLogger, redact, setLogSecrets } from "../src/logger.js";
import { messageThrottler, networkRetry } from "../src/retry.js";
import { WEBSITE, badRequest, makeBridge, visitor } from "./fakes.js";

/** A Telegram stand-in on localhost that drops every connection while `down` is set. */
async function fakeTelegramServer() {
  const state = { down: false, requests: 0 };
  const server = createServer((req, res) => {
    state.requests++;
    if (state.down) return void req.socket.destroy();
    const method = req.url!.split("/").pop();
    const result = method === "getUpdates" ? [] : { id: 1, is_bot: true, first_name: "b", username: "b" };
    setTimeout(() => res.setHeader("content-type", "application/json").end(JSON.stringify({ ok: true, result })), 5);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const apiRoot = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { state, apiRoot, close: () => (server.closeAllConnections(), server.close()) };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("recovers soon after a network outage and can be stopped during one", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { state, apiRoot, close } = await fakeTelegramServer();
  const bot = new Bot("123456:SECRETTOKEN", { client: { apiRoot } });
  bot.api.config.use(networkRetry({ firstDelayMs: 10, maxDelayMs: 40 }));
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30, rethrowHttpErrors: true }));
  await bot.init();
  const runner = run(bot, { runner: { retryInterval: 50, silent: true } });
  state.down = true;
  await sleep(300);
  const call = bot.api.getMe();
  await sleep(100);
  state.down = false;
  const back = Date.now();
  expect((await call).id).toBe(1);
  expect(Date.now() - back).toBeLessThan(1000); // the delay is capped, it does not keep doubling
  const before = state.requests;
  await sleep(200);
  expect(state.requests).toBeGreaterThan(before); // polling goes on

  state.down = true;
  await sleep(100);
  const stopping = Date.now();
  await runner.stop();
  expect(Date.now() - stopping).toBeLessThan(1000);
  close();
  vi.restoreAllMocks();
});

it("keeps tokens and message contents out of the log", async () => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  const bot = new Bot("123456:SECRETTOKEN", { client: { apiRoot: "http://127.0.0.1:9" } });
  const network = await bot.api.getMe().catch((err: unknown) => err);
  const refused = badRequest("chat not found");
  (refused as { payload: unknown }).payload = { text: "visitor secret" };
  createLogger("x").error("boom", network);
  createLogger("x").error("boom", refused);
  spy.mockRestore();
  expect(lines.join("\n")).toContain("caused by"); // still useful for finding the problem
  expect(lines.join("\n")).not.toMatch(/SECRETTOKEN|visitor secret/);
  setLogSecrets(["crisp-key-value", undefined, ""]);
  expect(redact("key crisp-key-value!")).toBe("key [redacted]!");
  setLogSecrets([]);
});

it("splitHtml keeps emoji whole", () => {
  for (const part of splitHtml("a" + "😀".repeat(3000))) expect(part.isWellFormed()).toBe(true);
});
it("a long link is not cut inside its tag", () => {
  expect(splitHtml(visitorLink("https://x.example/" + "a".repeat(5000), "f"))).toHaveLength(1);
});
it("header stays under the limit with long custom data", () => {
  const data = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ["k" + i, "v".repeat(2000)]));
  expect(renderHeader({ data } as never, "n", "w", "s").length).toBeLessThan(4096);
});
it("a message Telegram can never accept is not retried forever", async () => {
  const { bridge, telegram } = makeBridge();
  const send = telegram.sendMessage.bind(telegram);
  telegram.sendMessage = async (c: number, t: string, o: any) => {
    if (!t.trim()) throw badRequest("message text is empty", "sendMessage");
    return send(c, t, o);
  };
  await bridge.onVisitorMessage(visitor(" ", { fp: 5 }));
  expect(bridge.needsCatchUp).toBe(false);
});
it("one refused message does not hold back the others sent with it", async () => {
  const { bridge, telegram } = makeBridge();
  const send = telegram.sendMessage.bind(telegram);
  telegram.sendMessage = async (c: number, t: string, o: any) => {
    if (t.includes("bad")) throw badRequest("strings must be encoded in UTF-8", "sendMessage");
    return send(c, t, o);
  };
  await Promise.all(["one", "bad", "two"].map((t, i) => bridge.onVisitorMessage(visitor(t, { fp: 20 + i }))));
  expect(telegram.texts().slice(1)).toEqual(["one", expect.stringContaining("请在 Crisp 中查看"), "two"]);
  expect(bridge.needsCatchUp).toBe(false);
});
it("expiry skips a conversation that became active meanwhile", async () => {
  const { bridge, store, telegram } = makeBridge();
  for (const s of ["s1", "s2"]) {
    await bridge.onVisitorMessage(visitor("hi", { session: s }));
    store.update(s, { lastActivity: 1 });
  }
  const close = telegram.closeForumTopic.bind(telegram);
  let first = true;
  telegram.closeForumTopic = (async (c: number, t: number) => {
    if (first) { first = false; await bridge.onVisitorMessage(visitor("back", { session: "s2", fp: 99 })); }
    return close(c, t);
  }) as never;
  await bridge.expireIdleSessions(30);
  expect(store.get("s2")).toBeDefined();
});
it("operator is not told a delivered reply failed", async () => {
  const { bridge, store, telegram, crisp } = makeBridge({ env: { OPENAI_DEFAULT_ENABLED: "true" }, ai: true });
  await bridge.onVisitorMessage(visitor("hi"));
  telegram.sendMessage = async () => { throw badRequest("too many requests", "sendMessage"); };
  await bridge.operatorText(store.get("session_abc")!, "hello", "Bob");
  expect(crisp.sent.at(-1)?.[1]).toBe("hello");
});
it("AI does not answer after an operator took over", async () => {
  const { bridge, store, crisp } = makeBridge({ env: { OPENAI_DEFAULT_ENABLED: "true", OPENAI_MODE: "auto" }, ai: true });
  const ai = bridge.ai!; const reply = ai.reply.bind(ai);
  ai.reply = async (s, t) => { await bridge.operatorText(store.get(s)!, "human here", "Bob"); return reply(s, t); };
  await bridge.onVisitorMessage(visitor("q"));
  expect(crisp.sent.map((x) => x[1])).toEqual(["human here"]);
});
it("/delete does not first close the topic via Crisp's own event", async () => {
  const { bridge, store, telegram, crisp } = makeBridge();
  await bridge.onVisitorMessage(visitor("hi"));
  crisp.setState = async (s: string) => {
    void bridge.onSessionState({ website_id: bridge.cfg.crisp.website, session_id: s, inbox_id: null, state: "resolved" } as never);
    await new Promise((r) => setTimeout(r, 5));
  };
  await bridge.deleteConversation(store.get("session_abc")!);
  expect(telegram.calls.map((c) => c[0])).not.toContain("closeForumTopic");
});

// ---------------------------------------------------------------- second review (section 十)

it("exits with 2 and shows no secrets when config.yml is broken", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "crisp-tg-"));
  const file = path.join(dir, "config.yml");
  writeFileSync(file, "bot:\n  token: 999999:FAKETOKENVALUE: x\n");
  const run = (target: string) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], { env: { ...process.env, CONFIG_FILE: target }, encoding: "utf8" });
  const broken = run(file);
  expect(broken.status).toBe(2);
  expect(broken.stderr).toContain("line 2");
  expect(broken.stderr).not.toContain("FAKETOKEN");
  expect(run(dir).status).toBe(2); // unreadable
  rmSync(dir, { recursive: true });
}, 30_000);

it("keeps the visitor details when a refresh cannot load them", async () => {
  const { bridge, store, telegram, crisp } = makeBridge();
  await bridge.onVisitorMessage(visitor("hi"));
  const edits: string[] = [];
  (telegram as any).editMessageText = async (_c: number, _m: number, text: string) => void edits.push(text);
  crisp.getMeta = async () => {
    throw new Error("HTTP 500");
  };
  await bridge.onSessionUpdated({ website_id: WEBSITE, session_id: "session_abc" } as never);
  expect(edits).toEqual([]);
  const before = telegram.calls.length;
  expect(await bridge.repostHeader(store.get("session_abc")!)).toBe(false);
  expect(telegram.calls.length).toBe(before);
});

it("the regular check finds a message whose live event never came, once, and leaves new ones alone", async () => {
  const { bridge, telegram, crisp } = makeBridge();
  await bridge.catchUp();
  const now = Date.now();
  crisp.conversations = [{ session_id: "s1", updated_at: now }];
  crisp.history.set("s1", [
    { from: "user", type: "text", content: "lost", fingerprint: 7, timestamp: now - 60_000 },
    { from: "user", type: "text", content: "just sent", fingerprint: 8, timestamp: now },
  ]);
  bridge.checkpoint();
  expect(await bridge.catchUp(30_000)).toBe(1);
  expect(telegram.texts().at(-1)).toContain("lost");
  expect(await bridge.catchUp(30_000)).toBe(0);
});

it("reactions and permission checks do not wait behind queued messages", async () => {
  const throttle = messageThrottler();
  const done: string[] = [];
  const prev = (async (method: string) => (done.push(method), { ok: true, result: true })) as never;
  for (let i = 0; i < 3; i++) void throttle(prev, "sendMessage", { chat_id: -1, text: "x" });
  void throttle(prev, "setMessageReaction", { chat_id: -1, message_id: 1 });
  void throttle(prev, "getChatAdministrators", { chat_id: -1 });
  await sleep(200);
  expect(done).toContain("setMessageReaction");
  expect(done).toContain("getChatAdministrators");
  expect(done.filter((m) => m === "sendMessage")).toHaveLength(1); // messages are still paced
});
