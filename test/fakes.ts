import { GrammyError } from "grammy";
import { AutoReplier } from "../src/autoreply.js";
import type { AIResponderLike } from "../src/ai.js";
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
  private nextId = 100;

  async createForumTopic(_chat: number, name: string) {
    this.calls.push(["createForumTopic", name]);
    return { message_thread_id: this.nextId++, name, icon_color: 0 };
  }
  async sendMessage(_chat: number, text: string, other: { message_thread_id?: number } = {}) {
    if (this.deletedTopics.has(other.message_thread_id!)) throw badRequest("message thread not found");
    this.calls.push(["sendMessage", other.message_thread_id, text]);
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
  async noop() {
    return true as const;
  }
  pinChatMessage = this.noop;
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
  private fp = 1;

  async sendText(sessionId: string, text: string, nickname: string) {
    this.sent.push([sessionId, text, nickname]);
    return this.fp++;
  }
  async sendFile(sessionId: string, url: string, _name: string, _mime: string, nickname: string) {
    this.sent.push([sessionId, ["file", url], nickname]);
    return this.fp++;
  }
  async markRead() {}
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
  forget() {}
  async reply(_sid: string, content: string) {
    return `AI:${content}`;
  }
}

export function makeBridge(opts: { env?: Record<string, string>; ai?: boolean; rules?: Record<string, string> } = {}) {
  const cfg = loadConfig(undefined, { ...BASE_ENV, ...opts.env });
  const telegram = new FakeTelegram();
  const crisp = new FakeCrisp();
  const bridge = new Bridge({
    cfg,
    store: new SessionStore(":memory:"),
    crisp,
    telegram: telegram as unknown as TelegramApi,
    ai: opts.ai ? new FakeAI() : undefined,
    autoreply: new AutoReplier(opts.rules ?? {}, 600),
  });
  bridge.echoGraceMs = 0;
  bridge.refreshDelayMs = 0;
  return { bridge, telegram, crisp, store: bridge.store };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function visitor(content: unknown, opts: { session?: string; type?: string; nickname?: string; fp?: number } = {}): any {
  return {
    website_id: WEBSITE,
    session_id: opts.session ?? "session_abc",
    type: opts.type ?? "text",
    from: "user",
    origin: "chat",
    content,
    fingerprint: opts.fp ?? 1,
    timestamp: 0,
    user: { nickname: opts.nickname ?? "Alice" },
  };
}
