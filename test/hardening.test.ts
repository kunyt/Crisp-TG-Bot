/** Regression tests for the pre-production review (docs/AUDIT.md, section 九). */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { autoRetry } from "@grammyjs/auto-retry";
import { run } from "@grammyjs/runner";
import { Bot } from "grammy";
import { expect, it, vi } from "vitest";
import { renderHeader, splitHtml, visitorLink } from "../src/formatting.js";
import { createLogger, redact, setLogSecrets } from "../src/logger.js";
import { networkRetry } from "../src/retry.js";
import { badRequest, makeBridge, visitor } from "./fakes.js";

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
