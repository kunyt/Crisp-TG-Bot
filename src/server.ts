/**
 * Webhook mode: a small HTTP server that a reverse proxy (Nginx) forwards to. Telegram and Crisp
 * push updates here instead of the bot polling for them.
 *
 * Both endpoints answer as soon as the request is authenticated and parsed, then process the
 * update in the background: Telegram and Crisp both give up (and retry) when a hook is slow, and
 * forwarding a message can legitimately take several seconds.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { createLogger, describeError } from "./logger.js";

const log = createLogger("server");

/** Telegram updates and Crisp hooks are a few KB; anything larger is not one of them. */
const MAX_BODY_BYTES = 1024 * 1024;

export const TELEGRAM_HOOK_PATH = "/telegram";
export const CRISP_HOOK_PATH = "/crisp";
export const HEALTH_PATH = "/healthz";

/** A stable secret derived from a credential, so webhook mode works without extra settings. */
export function deriveSecret(credential: string, purpose: string): string {
  return createHmac("sha256", credential).update(`crisp-tg-bot:${purpose}`).digest("base64url").slice(0, 40);
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Check a Crisp Web Hook signature: hex HMAC-SHA256 of "[timestamp;body]" with the plugin's
 * signing secret. The SDK signs the re-serialized JSON, so both the raw body and its
 * re-serialization are accepted.
 */
export function verifyCrispSignature(secret: string, rawBody: string, timestamp: string, signature: string): boolean {
  if (!secret || !timestamp || !signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const sign = (body: string) => createHmac("sha256", secret).update(`[${timestamp};${body}]`).digest("hex");
  if (safeEqual(sign(rawBody), signature.toLowerCase())) return true;
  try {
    return safeEqual(sign(JSON.stringify(JSON.parse(rawBody))), signature.toLowerCase());
  } catch {
    return false;
  }
}

export type Accepted = "ok" | "busy";

export interface WebhookHandlers {
  /** Base path of the public URL ("" or e.g. "/bot"); Nginx passes the path through unchanged. */
  basePath: string;
  telegramSecret: string;
  crispPathToken: string;
  /** Empty: Crisp hooks are authenticated by the secret URL alone. */
  crispSigningSecret: string;
  /** Start processing a Telegram update; "busy" makes Telegram retry later. */
  onTelegramUpdate(update: unknown): Accepted;
  /** Start processing a Crisp hook; an Error means it cannot be accepted now (Crisp retries). */
  onCrispHook(body: Record<string, unknown>): Accepted | Error;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseObject(raw: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "expected a JSON object");
  return value as Record<string, unknown>;
}

const header = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
};

function reply(res: ServerResponse, status: number, text = ""): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

/** Route one request. Exported for tests. */
export async function handleRequest(h: WebhookHandlers, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  let route = url.pathname;
  if (h.basePath) {
    if (route !== h.basePath && !route.startsWith(`${h.basePath}/`)) return reply(res, 404, "not found");
    route = route.slice(h.basePath.length) || "/";
  }

  if (route === HEALTH_PATH) {
    return req.method === "GET" || req.method === "HEAD" ? reply(res, 200, "ok") : reply(res, 405);
  }

  const isTelegram = route === TELEGRAM_HOOK_PATH;
  const isCrisp = route === `${CRISP_HOOK_PATH}/${h.crispPathToken}`;
  if (!isTelegram && !isCrisp) return reply(res, 404, "not found");
  if (req.method !== "POST") return reply(res, 405);

  try {
    if (isTelegram) {
      if (!safeEqual(header(req, "x-telegram-bot-api-secret-token"), h.telegramSecret)) {
        log.warn(`Rejected a Telegram webhook call with a wrong secret token from ${req.socket.remoteAddress}`);
        return reply(res, 401);
      }
      const update = parseObject(await readBody(req));
      if (h.onTelegramUpdate(update) === "busy") return reply(res, 503, "busy");
      return reply(res, 200);
    }

    const raw = await readBody(req);
    if (h.crispSigningSecret) {
      const ok = verifyCrispSignature(
        h.crispSigningSecret,
        raw,
        header(req, "x-crisp-request-timestamp"),
        header(req, "x-crisp-signature"),
      );
      if (!ok) {
        log.warn(`Rejected a Crisp hook with a missing or wrong signature from ${req.socket.remoteAddress}`);
        return reply(res, 401);
      }
    }
    const result = h.onCrispHook(parseObject(raw));
    if (result instanceof Error) {
      log.warn(`Crisp hook not accepted: ${result.message}`);
      return reply(res, result.message.includes("malformatted") || result.message.includes("empty") ? 400 : 503);
    }
    return reply(res, result === "busy" ? 503 : 200);
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status === 413) {
        // The client may still be sending: discard the rest (Nginx caps it at 2 MB) so it gets
        // the answer, and close the connection afterwards.
        res.setHeader("connection", "close");
        req.resume();
      }
      return reply(res, err.status, err.message);
    }
    log.error(`Webhook request failed: ${describeError(err)}`, err);
    return reply(res, 500);
  }
}

export interface WebhookServer {
  listen(port: number, host: string): Promise<void>;
  /** Stop accepting requests and wait for open ones to finish. */
  close(): Promise<void>;
  readonly server: Server;
}

export function createWebhookServer(h: WebhookHandlers): WebhookServer {
  const server = createServer((req, res) => {
    void handleRequest(h, req, res);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000; // longer than Nginx's upstream keepalive_timeout default (60s)
  return {
    server,
    listen: (port, host) =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      }),
    close: () =>
      new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeIdleConnections();
        // Requests are answered within milliseconds; anything still open after this is stuck.
        setTimeout(() => server.closeAllConnections(), 2000).unref();
      }),
  };
}
