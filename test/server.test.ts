import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { CrispService } from "../src/crisp.js";
import { type WebhookHandlers, type WebhookServer, createWebhookServer, deriveSecret, verifyCrispSignature } from "../src/server.js";

const BASE_ENV = { BOT_TOKEN: "1:a", BOT_GROUPID: "-100", CRISP_ID: "i", CRISP_KEY: "k", CRISP_WEBSITE: "w", CONFIG_FILE: "missing.yml" };
const TG_SECRET = "tg-secret-0123456789";
const PATH_TOKEN = "path-token-0123456789";

let running: WebhookServer | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

async function serve(overrides: Partial<WebhookHandlers> = {}) {
  const telegram: unknown[] = [];
  const crisp: Record<string, unknown>[] = [];
  const handlers: WebhookHandlers = {
    basePath: "",
    telegramSecret: TG_SECRET,
    crispPathToken: PATH_TOKEN,
    crispSigningSecret: "",
    onTelegramUpdate: (u) => (telegram.push(u), "ok"),
    onCrispHook: (b) => (crisp.push(b), "ok"),
    ...overrides,
  };
  running = createWebhookServer(handlers);
  await running.listen(0, "127.0.0.1");
  const { port } = running.server.address() as AddressInfo;
  const call = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, init);
  return { telegram, crisp, call };
}

const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

const sign = (secret: string, timestamp: string, body: string) =>
  createHmac("sha256", secret).update(`[${timestamp};${body}]`).digest("hex");

describe("webhook server", () => {
  it("answers the health check and 404s everything else", async () => {
    const { call } = await serve();
    expect((await call("/healthz")).status).toBe(200);
    expect((await call("/")).status).toBe(404);
    expect((await call("/crisp/wrong-token-000000000", post({}))).status).toBe(404);
  });

  it("accepts Telegram updates only with the secret token", async () => {
    const { telegram, call } = await serve();
    expect((await call("/telegram", post({ update_id: 1 }))).status).toBe(401);
    expect((await call("/telegram", post({ update_id: 1 }, { "x-telegram-bot-api-secret-token": "nope" }))).status).toBe(401);
    expect(telegram).toEqual([]);
    const ok = await call("/telegram", post({ update_id: 2 }, { "x-telegram-bot-api-secret-token": TG_SECRET }));
    expect(ok.status).toBe(200);
    expect(telegram).toEqual([{ update_id: 2 }]);
    expect((await call("/telegram", { method: "GET" })).status).toBe(405);
    expect((await call("/telegram", post("not json", { "x-telegram-bot-api-secret-token": TG_SECRET }))).status).toBe(400);
  });

  it("asks Telegram to retry when busy", async () => {
    const { call } = await serve({ onTelegramUpdate: () => "busy" });
    expect((await call("/telegram", post({ update_id: 1 }, { "x-telegram-bot-api-secret-token": TG_SECRET }))).status).toBe(503);
  });

  it("rejects oversized bodies", async () => {
    const { call } = await serve();
    const res = await call("/telegram", post({ x: "a".repeat(1100 * 1024) }, { "x-telegram-bot-api-secret-token": TG_SECRET }));
    expect(res.status).toBe(413);
  });

  it("accepts Crisp hooks on the secret path, with a valid signature when a secret is set", async () => {
    const { crisp, call } = await serve({ crispSigningSecret: "shh" });
    const body = JSON.stringify({ website_id: "w", event: "message:send", data: { session_id: "s" }, timestamp: 1 });
    const ts = "1733300000";
    expect((await call(`/crisp/${PATH_TOKEN}`, post(body))).status).toBe(401);
    expect((await call(`/crisp/${PATH_TOKEN}`, post(body, { "x-crisp-request-timestamp": ts, "x-crisp-signature": sign("other", ts, body) }))).status).toBe(401);
    expect(crisp).toEqual([]);
    const ok = await call(`/crisp/${PATH_TOKEN}`, post(body, { "x-crisp-request-timestamp": ts, "x-crisp-signature": sign("shh", ts, body) }));
    expect(ok.status).toBe(200);
    expect(crisp).toEqual([JSON.parse(body)]);
  });

  it("asks Crisp to retry when the hook cannot be taken yet", async () => {
    const { call } = await serve({ onCrispHook: () => new Error("Crisp hooks are not bound yet") });
    expect((await call(`/crisp/${PATH_TOKEN}`, post({ event: "x", data: {} }))).status).toBe(503);
  });

  it("serves under the base path of the public URL", async () => {
    const { telegram, call } = await serve({ basePath: "/bot" });
    expect((await call("/telegram", post({}, { "x-telegram-bot-api-secret-token": TG_SECRET }))).status).toBe(404);
    expect((await call("/bot/telegram", post({ update_id: 3 }, { "x-telegram-bot-api-secret-token": TG_SECRET }))).status).toBe(200);
    expect((await call("/bot/healthz")).status).toBe(200);
    expect(telegram).toHaveLength(1);
  });
});

describe("webhook helpers", () => {
  it("derives stable secrets that Telegram accepts", () => {
    const a = deriveSecret("1:a", "telegram-webhook");
    expect(a).toBe(deriveSecret("1:a", "telegram-webhook"));
    expect(a).not.toBe(deriveSecret("1:a", "crisp-webhook"));
    expect(a).toMatch(/^[A-Za-z0-9_-]{40}$/);
  });

  it("verifies Crisp signatures over the raw body or its re-serialization", () => {
    const raw = '{ "event": "message:send", "data": {} }';
    expect(verifyCrispSignature("s", raw, "1", sign("s", "1", raw))).toBe(true);
    expect(verifyCrispSignature("s", raw, "1", sign("s", "1", JSON.stringify(JSON.parse(raw))))).toBe(true);
    expect(verifyCrispSignature("s", raw, "2", sign("s", "1", raw))).toBe(false);
    expect(verifyCrispSignature("s", raw, "1", "zz")).toBe(false);
    expect(verifyCrispSignature("", raw, "1", sign("", "1", raw))).toBe(false);
  });
});

describe("Crisp Web Hooks mode", () => {
  it("dispatches pushed events to the listeners and reports itself connected", async () => {
    const crisp = new CrispService("i", "k", "w", "webhooks");
    expect(crisp.receiveHook({ event: "message:send", data: {} })).toBeInstanceOf(Error);
    const seen: unknown[] = [];
    const onConnect = vi.fn();
    await crisp.listen({ "message:send": async (d) => void seen.push(d) }, onConnect);
    expect(crisp.connected).toBe(true);
    expect(onConnect).toHaveBeenCalledOnce();
    expect(crisp.receiveHook({ website_id: "w", event: "message:send", data: { session_id: "s" } })).toBeNull();
    expect(crisp.receiveHook({ event: "session:removed", data: {} })).toBeNull(); // not listened to: ignored
    expect(crisp.receiveHook({ event: "message:send" })).toBeInstanceOf(Error);
    await new Promise((r) => setImmediate(r));
    expect(seen).toEqual([{ session_id: "s" }]);
    crisp.close();
    expect(crisp.connected).toBe(false);
  });
});

describe("server config", () => {
  it("defaults to polling", () => {
    const cfg = loadConfig(undefined, BASE_ENV);
    expect(cfg.server).toMatchObject({ mode: "polling", listen: "127.0.0.1", port: 3000 });
  });

  it("requires an https public URL in webhook mode", () => {
    expect(() => loadConfig(undefined, { ...BASE_ENV, SERVER_MODE: "webhook" })).toThrow(ConfigError);
    expect(() => loadConfig(undefined, { ...BASE_ENV, SERVER_MODE: "webhook", SERVER_PUBLIC_URL: "http://bot.example.com" })).toThrow(/https/);
    const cfg = loadConfig(undefined, { ...BASE_ENV, SERVER_MODE: "webhook", SERVER_PUBLIC_URL: "https://bot.example.com/", SERVER_PORT: "3100" });
    expect(cfg.server.publicUrl).toBe("https://bot.example.com");
    expect(cfg.server.port).toBe(3100);
  });

  it("validates the mode, port and secrets", () => {
    expect(() => loadConfig(undefined, { ...BASE_ENV, SERVER_MODE: "push" })).toThrow(/server.mode/);
    expect(() => loadConfig(undefined, { ...BASE_ENV, SERVER_PORT: "70000" })).toThrow(/server.port/);
    expect(() => loadConfig(undefined, { ...BASE_ENV, SERVER_TELEGRAM_SECRET: "short" })).toThrow(/telegramSecret/);
  });
});
