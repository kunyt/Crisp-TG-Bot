/** AI replies through any OpenAI-compatible chat completions API, with usage limits. */
import OpenAI from "openai";
import type { Config } from "./config.js";
import { clip } from "./formatting.js";
import { createLogger, describeError } from "./logger.js";

const log = createLogger("ai");
const MAX_TRACKED_SESSIONS = 2000;
const HOUR_MS = 3_600_000;

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
type ChatBody = { model: string; messages: ChatMessage[]; max_tokens?: number; max_completion_tokens?: number };

/** The part of the OpenAI client we use; lets tests inject a fake. */
export interface ChatClient {
  chat: { completions: { create(body: ChatBody): Promise<{ choices: { message: { content: string | null } }[] }> } };
}

/** An answer, or why there is none (`limited` is shown to operators). */
export type AIResult = { answer: string } | { limited: string } | { failed: true } | { empty: true };

export interface AIResponderLike {
  remember(sessionId: string, role: "user" | "assistant", content: string): void;
  /** Take back an answer `reply` added to the history (it was not sent to the visitor). */
  retract(sessionId: string, answer: string): void;
  forget(sessionId: string): void;
  reply(sessionId: string, content: string): Promise<AIResult>;
}

/** api.openai.com wants `max_completion_tokens` (reasoning models reject `max_tokens`); most compatible APIs want `max_tokens`. */
function isOpenAI(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  try {
    return new URL(baseUrl).host === "api.openai.com";
  } catch {
    return false;
  }
}

export class AIResponder implements AIResponderLike {
  private readonly client: ChatClient;
  private readonly history = new Map<string, ChatMessage[]>();
  /** Answer times per conversation, for the hourly limit. */
  private readonly recent = new Map<string, number[]>();
  private day = "";
  private usedToday = 0;

  constructor(
    private readonly cfg: Config["openai"],
    client?: ChatClient,
    private readonly now: () => number = Date.now,
  ) {
    this.client =
      client ??
      (new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseUrl, timeout: cfg.timeoutMs, maxRetries: 1 }) as unknown as ChatClient);
  }

  private clip(text: string): string {
    return text.length > this.cfg.maxInputChars ? clip(text, this.cfg.maxInputChars) + "…" : text;
  }

  remember(sessionId: string, role: "user" | "assistant", content: string): void {
    if (this.cfg.historySize <= 0 || !content) return;
    const items = this.history.get(sessionId) ?? [];
    this.history.delete(sessionId); // re-insert to keep LRU order
    items.push({ role, content: this.clip(content) });
    this.history.set(sessionId, items.slice(-this.cfg.historySize * 2));
    while (this.history.size > MAX_TRACKED_SESSIONS) this.history.delete(this.history.keys().next().value!);
  }

  retract(sessionId: string, answer: string): void {
    const items = this.history.get(sessionId);
    if (!items) return;
    const content = this.clip(answer);
    const index = items.findLastIndex((m) => m.role === "assistant" && m.content === content);
    if (index !== -1) items.splice(index, 1);
  }

  forget(sessionId: string): void {
    this.history.delete(sessionId);
    this.recent.delete(sessionId);
  }

  /** Reserve one call against the limits, or say which limit was hit. */
  private takeQuota(sessionId: string): string | undefined {
    const now = this.now();
    const today = new Date(now).toDateString();
    if (today !== this.day) {
      this.day = today;
      this.usedToday = 0;
    }
    if (this.cfg.dailyLimit && this.usedToday >= this.cfg.dailyLimit) {
      return `已达今日 AI 调用上限（${this.cfg.dailyLimit} 次）`;
    }
    const times = (this.recent.get(sessionId) ?? []).filter((t) => now - t < HOUR_MS);
    if (this.cfg.sessionHourlyLimit && times.length >= this.cfg.sessionHourlyLimit) {
      this.recent.set(sessionId, times);
      return `本会话已达每小时 AI 调用上限（${this.cfg.sessionHourlyLimit} 次）`;
    }
    times.push(now);
    this.recent.delete(sessionId);
    this.recent.set(sessionId, times);
    while (this.recent.size > MAX_TRACKED_SESSIONS) this.recent.delete(this.recent.keys().next().value!);
    this.usedToday++;
    return undefined;
  }

  async reply(sessionId: string, content: string): Promise<AIResult> {
    const limited = this.takeQuota(sessionId);
    if (limited) {
      log.warn(`AI skipped for ${sessionId}: ${limited}`);
      this.remember(sessionId, "user", content);
      return { limited };
    }
    const question = this.clip(content);
    const body: ChatBody = {
      model: this.cfg.model,
      messages: [
        ...(this.cfg.payload ? [{ role: "system" as const, content: this.cfg.payload }] : []),
        ...(this.history.get(sessionId) ?? []),
        { role: "user", content: question },
      ],
    };
    if (this.cfg.maxTokens) {
      if (isOpenAI(this.cfg.baseUrl)) body.max_completion_tokens = this.cfg.maxTokens;
      else body.max_tokens = this.cfg.maxTokens;
    }
    try {
      const response = await this.client.chat.completions.create(body);
      const answer = response.choices[0]?.message.content?.trim();
      this.remember(sessionId, "user", question);
      if (!answer) return { empty: true };
      this.remember(sessionId, "assistant", answer);
      return { answer };
    } catch (err) {
      log.error(`AI request failed for ${sessionId}: ${describeError(err)}`);
      return { failed: true };
    }
  }
}
