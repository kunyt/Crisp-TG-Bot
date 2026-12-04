/** Thin wrapper over the official crisp-api SDK (REST + RTM over WebSockets). */
import {
  Crisp,
  type Conversation,
  type ConversationMessage,
  type ConversationMeta,
  type ConversationState,
  type EventName,
  type EventsMap,
} from "crisp-api";
import { createLogger, describeError } from "./logger.js";

const log = createLogger("crisp");

/** What the bridge needs from Crisp; implemented by CrispService and by test fakes. */
export interface CrispGateway {
  sendText(sessionId: string, text: string, nickname: string, avatar?: string): Promise<number | undefined>;
  sendFile(sessionId: string, url: string, name: string, mime: string, nickname: string, avatar?: string): Promise<number | undefined>;
  markRead(sessionId: string, fingerprints: number[]): Promise<void>;
  getMeta(sessionId: string): Promise<ConversationMeta>;
  setState(sessionId: string, state: ConversationState): Promise<void>;
  /** Conversations ordered by last update, newest first (used to catch up after downtime). */
  listRecentConversations(page: number): Promise<Conversation[]>;
  /** Messages of a conversation newer than `timestampAfter` (milliseconds). */
  getMessagesAfter(sessionId: string, timestampAfter: number): Promise<ConversationMessage[]>;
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

  constructor(
    identifier: string,
    key: string,
    readonly websiteId: string,
  ) {
    this.client.authenticateTier("plugin", identifier, key);
  }

  /** Fail fast when the plugin credentials or website id are wrong. */
  async verify(): Promise<void> {
    try {
      await this.client.plugin.getConnectAccount();
      await this.client.website.getWebsite(this.websiteId);
    } catch (err) {
      throw new Error(`Crisp credential check failed: ${describeError(err)}`);
    }
  }

  /**
   * Subscribe to RTM events. The SDK resolves the endpoint, authenticates, and re-authenticates
   * after every reconnect on its own. All listeners must be bound in this single call.
   */
  async listen(handlers: CrispHandlers, onConnect?: () => void): Promise<void> {
    const bindings = Object.entries(handlers).map(([event, handler]) =>
      this.client.on(event, (data: unknown) => {
        (handler as (d: unknown) => Promise<void>)(data).catch((err: unknown) =>
          log.error(`Error while handling Crisp event ${event}: ${describeError(err)}`, err),
        );
      }),
    );
    await Promise.all(bindings);
    const socket = this.client.socket;
    socket?.on("connect", () => {
      log.info("Crisp RTM connected");
      onConnect?.();
    });
    socket?.on("disconnect", (reason: string) => log.warn(`Crisp RTM disconnected: ${reason}`));
    socket?.io.on("reconnect_attempt", (n: number) => log.info(`Reconnecting to Crisp RTM (attempt ${n})`));
    log.info(`Listening to Crisp RTM events: ${Object.keys(handlers).join(", ")}`);
    if (socket?.connected) onConnect?.(); // connected before the listener was attached
  }

  /** Whether the RTM socket is currently connected (events are flowing). */
  get connected(): boolean {
    return Boolean(this.client.socket?.connected);
  }

  close(): void {
    this.client.socket?.disconnect();
  }

  // ------------------------------------------------------------------ REST

  private async send(sessionId: string, message: Record<string, unknown>): Promise<number | undefined> {
    const data = (await this.client.website.sendMessageInConversation(
      this.websiteId,
      sessionId,
      message as never,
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
    await this.client.website.markMessagesReadInConversation(this.websiteId, sessionId, {
      from: "user",
      origin: "chat",
      fingerprints,
    });
  }

  getMeta(sessionId: string): Promise<ConversationMeta> {
    return this.client.website.getConversationMetas(this.websiteId, sessionId);
  }

  async setState(sessionId: string, state: ConversationState): Promise<void> {
    await this.client.website.changeConversationState(this.websiteId, sessionId, state);
  }

  listRecentConversations(page: number): Promise<Conversation[]> {
    return this.client.website.listConversations(this.websiteId, page, { order_date_updated: 1, per_page: 20 });
  }

  getMessagesAfter(sessionId: string, timestampAfter: number): Promise<ConversationMessage[]> {
    return this.client.website.getMessagesInConversation(this.websiteId, sessionId, undefined, timestampAfter);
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
