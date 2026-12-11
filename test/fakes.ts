import type { Conversation, ConversationMessage } from "crisp-api";
import { GrammyError } from "grammy";
import { AutoReplier } from "../src/autoreply.js";
import type { AIResponderLike, AIResult } from "../src/ai.js";
import { Bridge, type TelegramApi } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import type { CrispGateway } from "../src/crisp.js";
import { SessionStore } from "../src/store.js";

export const WEBSITE = "11111111-2222-3333-4444-555555555555";
export const BASE_ENV = {
  BOT_TOKEN: "123:abc",
  BOT_GROUPID: "-1001",
  CRISP_ID: "id",
  CRISP_KEY: "key",
  CRISP_WEBSITE: WEBSITE,
  CONFIG_FILE: "does-not-exist.yml",
};

export const badRequest = (description: string, method = "sendMessage") =>
  new GrammyError(`Call to '${method}' failed!`, { ok: false, error_code: 400, description: `Bad Request: ${description}` }, method, {});

type Call = [method: string, ...args: unknown[]];

/** Records Telegram calls; can simulate deleted topics. */
export class FakeTelegram {
  calls: Call[] = [];
  deletedTopics = new Set<number>();
  /** Number of upcoming sendMessage calls that fail with a network error. */
  failSends = 0;
  private nextId = 100;

  async createForumTopic(_chat: number, name: string) {
    this.calls.push(["createForumTopic", name]);
    return { message_thread_id: this.nextId++, name, icon_color: 0 };
  }
  lastMarkup: unknown;
  /** Options of the last successful sendMessage. */
  lastOptions: Record<string, unknown> = {};
  /** When set, deleteForumTopic fails with this Telegram error description. */
  failDelete: string | undefined;
  async sendMessage(_chat: number, text: string, other: { message_thread_id?: number; reply_markup?: unknown } = {}) {
    this.lastMarkup = other.reply_markup;
    if (this.deletedTopics.has(other.message_thread_id!)) throw badRequest("message thread not found");
    if (this.failSends > 0) {
      this.failSends--;
      throw new Error("network down");
    }
    this.calls.push(["sendMessage", other.message_thread_id, text]);
    this.lastOptions = other;
    return { message_id: this.nextId++ };
  }
  async sendPhoto(_chat: number, photo: string, other: { message_thread_id?: number } = {}) {
    this.calls.push(["sendPhoto", other.message_thread_id, photo]);
    return { message_id: this.nextId++ };
  }
  async sendDocument(): Promise<never> {
    throw badRequest("failed to get HTTP URL content", "sendDocument");
  }
  sendAnimation = this.sendDocument;
  sendAudio = this.sendDocument;
  async closeForumTopic(_chat: number, thread: number) {
    this.calls.push(["closeForumTopic", thread]);
    return true as const;
  }
  async deleteForumTopic(_chat: number, thread: number) {
    if (this.failDelete) throw badRequest(this.failDelete, "deleteForumTopic");
    this.calls.push(["deleteForumTopic", thread]);
    this.deletedTopics.add(thread);
    return true as const;
  }
  async noop() {
    return true as const;
  }
  async pinChatMessage(_chat: number, messageId: number) {
    this.calls.push(["pinChatMessage", messageId]);
    return true as const;
  }
  async unpinChatMessage(_chat: number, messageId: number) {
    this.calls.push(["unpinChatMessage", messageId]);
    return true as const;
  }
  editForumTopic = this.noop;
  reopenForumTopic = this.noop;
  editMessageText = this.noop;
  editMessageReplyMarkup = this.noop;

  texts(): string[] {
    return this.calls.filter((c) => c[0] === "sendMessage").map((c) => c[2] as string);
  }
}

export class FakeCrisp implements CrispGateway {
  sent: [sessionId: string, content: unknown, nickname: string][] = [];
  states: [string, string][] = [];
  read: [sessionId: string, fingerprints: number[]][] = [];
  /** Returned by listRecentConversations, newest first. */
  conversations: Partial<Conversation>[] = [];
  /** Message history per conversation, returned by getMessagesAfter. */
  history = new Map<string, Partial<ConversationMessage>[]>();
  private fp = 1;

  async sendText(sessionId: string, text: string, nickname: string) {
    this.sent.push([sessionId, text, nickname]);
    return this.fp++;
  }
  async sendFile(sessionId: string, url: string, _name: string, _mime: string, nickname: string) {
    this.sent.push([sessionId, ["file", url], nickname]);
    return this.fp++;
  }
  async markRead(sessionId: string, fingerprints: number[]) {
    this.read.push([sessionId, fingerprints]);
  }
  async listRecentConversations(page: number) {
    return (page === 1 ? this.conversations : []) as Conversation[];
  }
  /** Pages of at most `pageSize` messages, newest before `before`, oldest first like Crisp. */
  pageSize = 3;
  async getMessagesBefore(sessionId: string, before?: number) {
    const older = (this.history.get(sessionId) ?? [])
      .filter((m) => before === undefined || (m.timestamp ?? 0) < before)
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
    return older.slice(-this.pageSize) as ConversationMessage[];
  }
  async getMeta() {
    return { email: "a@b.c", data: { Plan: "<Pro>" } };
  }
  async setState(sessionId: string, state: string) {
    this.states.push([sessionId, state]);
  }
}

export class FakeAI implements AIResponderLike {
  remembered: [string, string, string][] = [];
  remember(sid: string, role: string, content: string) {
    this.remembered.push([sid, role, content]);
  }
  retracted: [string, string][] = [];
  retract(sid: string, answer: string) {
    this.retracted.push([sid, answer]);
  }
  forget() {}
  /** Answers "AI:<question>" unless a limit reason or a fixed answer is set. */
  limited?: string;
  answer?: string;
  async reply(_sid: string, content: string): Promise<AIResult> {
    if (this.limited) return { limited: this.limited };
    return { answer: this.answer ?? `AI:${content}` };
  }
}

export function makeBridge(
  opts: { env?: Record<string, string>; ai?: boolean; rules?: Record<string, string>; connected?: () => boolean } = {},
) {
  const cfg = loadConfig(undefined, { ...BASE_ENV, ...opts.env });
  const telegram = new FakeTelegram();
  const crisp = new FakeCrisp();
  const ai = opts.ai ? new FakeAI() : undefined;
  const bridge = new Bridge({
    cfg,
    store: new SessionStore(":memory:"),
    crisp,
    telegram: telegram as unknown as TelegramApi,
    ai,
    autoreply: new AutoReplier(opts.rules ?? {}, 600),
    isConnected: opts.connected,
  });
  bridge.refreshDelayMs = 0;
  return { bridge, telegram, crisp, ai, store: bridge.store };
}

let visitorFingerprint = 10_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function visitor(
  content: unknown,
  opts: { session?: string; type?: string; nickname?: string; fp?: number; ts?: number } = {},
): any {
  return {
    website_id: WEBSITE,
    session_id: opts.session ?? "session_abc",
    type: opts.type ?? "text",
    from: "user",
    origin: "chat",
    content,
    fingerprint: opts.fp ?? visitorFingerprint++,
    timestamp: opts.ts ?? 0,
    user: { nickname: opts.nickname ?? "Alice" },
  };
}
