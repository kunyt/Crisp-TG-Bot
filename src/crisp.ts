/** Thin wrapper over the official crisp-api SDK (REST + RTM over WebSockets or Web Hooks). */
import {
  Crisp,
  type Conversation,
  type ConversationMessage,
  type ConversationMeta,
  type ConversationState,
  type EventName,
  type EventsMap,
} from "crisp-api";
import { ConfigError } from "./config.js";
import { createLogger, describeError } from "./logger.js";

const log = createLogger("crisp");

/** HTTP statuses that mean "try again later" and are safe to retry (the request was not processed). */
const RETRY_STATUSES = new Set([429, 503]);
const RETRY_DELAYS_MS = [1000, 3000, 8000];

const statusOf = (err: unknown) =>
  err && typeof err === "object" && "code" in err && typeof err.code === "number" ? err.code : undefined;

/** Run a Crisp REST call, retrying a few times when Crisp is rate limiting or briefly unavailable. */
export async function withRetry<T>(call: () => Promise<T>, delays = RETRY_DELAYS_MS): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const status = statusOf(err);
      if (status === undefined || !RETRY_STATUSES.has(status) || attempt >= delays.length) throw err;
      log.info(`Crisp answered HTTP ${status}, retrying in ${delays[attempt]! / 1000}s`);
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/** What the bridge needs from Crisp; implemented by CrispService and by test fakes. */
export interface CrispGateway {
  sendText(sessionId: string, text: string, nickname: string, avatar?: string): Promise<number | undefined>;
  sendFile(sessionId: string, url: string, name: string, mime: string, nickname: string, avatar?: string): Promise<number | undefined>;
  markRead(sessionId: string, fingerprints: number[]): Promise<void>;
  getMeta(sessionId: string): Promise<ConversationMeta>;
  setState(sessionId: string, state: ConversationState): Promise<void>;
  /** Conversations ordered by last update, newest first (used to catch up after downtime). */
  listRecentConversations(page: number): Promise<Conversation[]>;
  /**
   * One page of a conversation's messages, the newest ones before `timestampBefore` (ms), or the
   * newest overall when it is omitted. This is Crisp's own paging scheme for message history.
   */
  getMessagesBefore(sessionId: string, timestampBefore?: number): Promise<ConversationMessage[]>;
}

export type CrispHandlers = { [K in EventName]?: (data: EventsMap[K]) => Promise<void> };

/** Exposes the SDK's socket so connection state can be logged. */
class ObservableCrisp extends Crisp {
  get socket() {
    return this._socket;
  }
}

export class CrispService implements CrispGateway {
  readonly client = new ObservableCrisp();
  /** When the RTM socket was last seen disconnected (undefined while connected). */
  private disconnectedSince: number | undefined = Date.now();
  /** Web Hooks mode: events are pushed to our HTTP server and fed in with receiveHook(). */
  private hooksBound = false;

  constructor(
    identifier: string,
    key: string,
    readonly websiteId: string,
    readonly rtm: "websockets" | "webhooks" = "websockets",
  ) {
    this.client.authenticateTier("plugin", identifier, key);
    if (rtm === "webhooks") this.client.setRtmMode("webhooks");
  }

  /** Fail fast when the plugin credentials or website id are wrong. */
  async verify(): Promise<void> {
    try {
      await withRetry(() => this.client.plugin.getConnectAccount());
      await withRetry(() => this.client.website.getWebsite(this.websiteId));
    } catch (err) {
      const status = statusOf(err);
      // Wrong id/key or website: restarting will not help, so report it as a configuration error.
      if (status === 401 || status === 403 || status === 404) {
        throw new ConfigError(`Crisp rejected the plugin credentials or website id: ${describeError(err)}`);
      }
      throw new Error(`Crisp credential check failed: ${describeError(err)}`);
    }
  }

  /**
   * Subscribe to RTM events. The SDK resolves the endpoint, authenticates, and re-authenticates
   * after every reconnect on its own. All listeners must be bound in this single call.
   */
  async listen(handlers: CrispHandlers, onConnect?: () => void, onUnauthorized?: () => void): Promise<void> {
    const bindings = Object.entries(handlers).map(([event, handler]) =>
      this.client.on(event, (data: unknown) => {
        (handler as (d: unknown) => Promise<void>)(data).catch((err: unknown) =>
          log.error(`Error while handling Crisp event ${event}: ${describeError(err)}`, err),
        );
      }),
    );
    await Promise.all(bindings);
    if (this.rtm === "webhooks") {
      this.hooksBound = true;
      this.disconnectedSince = undefined;
      log.info(`Accepting Crisp Web Hooks for: ${Object.keys(handlers).join(", ")}`);
      onConnect?.(); // catch up on what was sent while the bot was down
      return;
    }
    const socket = this.client.socket;
    // The SDK throws from inside this socket event when authentication fails, which would crash
    // the process and restart it forever. Report it instead so the app can exit cleanly.
    socket?.removeAllListeners("unauthorized");
    socket?.on("unauthorized", () => {
      log.error("Crisp rejected the RTM authentication (plugin key revoked or plugin uninstalled?)");
      onUnauthorized?.();
    });
    socket?.on("connect", () => {
      this.disconnectedSince = undefined;
      log.info("Crisp RTM connected");
      onConnect?.();
    });
    socket?.on("disconnect", (reason: string) => {
      this.disconnectedSince ??= Date.now();
      log.warn(`Crisp RTM disconnected: ${reason}`);
    });
    socket?.io.on("reconnect_attempt", (n: number) => log.info(`Reconnecting to Crisp RTM (attempt ${n})`));
    log.info(`Listening to Crisp RTM events: ${Object.keys(handlers).join(", ")}`);
    if (socket?.connected) {
      this.disconnectedSince = undefined;
      onConnect?.(); // connected before the listener was attached
    }
  }

  /**
   * How long the RTM socket has been down (0 while connected). socket.io does not reconnect after
   * a server-side disconnect, so the app restarts the process when this grows too large.
   */
  get disconnectedForMs(): number {
    return this.disconnectedSince === undefined ? 0 : Date.now() - this.disconnectedSince;
  }

  /** Whether events are flowing: the RTM socket is connected, or Web Hooks are being accepted. */
  get connected(): boolean {
    return this.rtm === "webhooks" ? this.hooksBound : Boolean(this.client.socket?.connected);
  }

  /**
   * Feed one Web Hook payload ({website_id, event, data, timestamp}) to the listeners. Events we
   * do not listen to are ignored. Returns an Error when the payload is malformed or the listeners
   * are not bound yet (the HTTP layer then asks Crisp to retry).
   */
  receiveHook(body: Record<string, unknown>): Error | null {
    if (!this.hooksBound) return new Error("Crisp hooks are not bound yet");
    return this.client.receiveHook(body) ?? null;
  }

  close(): void {
    this.hooksBound = false;
    this.client.socket?.disconnect();
  }

  // ------------------------------------------------------------------ REST

  private async send(sessionId: string, message: Record<string, unknown>): Promise<number | undefined> {
    const data = (await withRetry(() =>
      this.client.website.sendMessageInConversation(this.websiteId, sessionId, message as never),
    )) as { fingerprint?: number } | undefined;
    return data?.fingerprint;
  }

  sendText(sessionId: string, text: string, nickname: string, avatar?: string) {
    return this.send(sessionId, operatorMessage("text", text, nickname, avatar));
  }

  sendFile(sessionId: string, url: string, name: string, mime: string, nickname: string, avatar?: string) {
    return this.send(sessionId, operatorMessage("file", { name, url, type: mime }, nickname, avatar));
  }

  async markRead(sessionId: string, fingerprints: number[]): Promise<void> {
    await withRetry(() =>
      this.client.website.markMessagesReadInConversation(this.websiteId, sessionId, {
        from: "user",
        origin: "chat",
        fingerprints,
      }),
    );
  }

  getMeta(sessionId: string): Promise<ConversationMeta> {
    return withRetry(() => this.client.website.getConversationMetas(this.websiteId, sessionId));
  }

  async setState(sessionId: string, state: ConversationState): Promise<void> {
    await withRetry(() => this.client.website.changeConversationState(this.websiteId, sessionId, state));
  }

  listRecentConversations(page: number): Promise<Conversation[]> {
    return withRetry(() =>
      this.client.website.listConversations(this.websiteId, page, { order_date_updated: 1, per_page: 20 }),
    );
  }

  getMessagesBefore(sessionId: string, timestampBefore?: number): Promise<ConversationMessage[]> {
    return withRetry(() => this.client.website.getMessagesInConversation(this.websiteId, sessionId, timestampBefore));
  }
}

export function operatorMessage(type: "text" | "file", content: unknown, nickname: string, avatar?: string) {
  return {
    type,
    from: "operator",
    origin: "chat",
    content,
    user: avatar ? { nickname, avatar } : { nickname },
  };
}
