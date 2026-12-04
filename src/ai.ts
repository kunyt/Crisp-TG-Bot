/** AI replies through any OpenAI-compatible chat completions API. */
import OpenAI from "openai";
import type { Config } from "./config.js";
import { createLogger, describeError } from "./logger.js";

const log = createLogger("ai");
const MAX_TRACKED_SESSIONS = 2000;

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/** The part of the OpenAI client we use; lets tests inject a fake. */
export interface ChatClient {
  chat: { completions: { create(body: { model: string; messages: ChatMessage[] }): Promise<{ choices: { message: { content: string | null } }[] }> } };
}

export interface AIResponderLike {
  remember(sessionId: string, role: "user" | "assistant", content: string): void;
  forget(sessionId: string): void;
  reply(sessionId: string, content: string): Promise<string | undefined>;
}

export class AIResponder implements AIResponderLike {
  private readonly client: ChatClient;
  private readonly history = new Map<string, ChatMessage[]>();

  constructor(
    private readonly cfg: Config["openai"],
    client?: ChatClient,
  ) {
    this.client =
      client ??
      (new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseUrl, timeout: cfg.timeoutMs, maxRetries: 1 }) as unknown as ChatClient);
  }

  remember(sessionId: string, role: "user" | "assistant", content: string): void {
    if (this.cfg.historySize <= 0 || !content) return;
    const items = this.history.get(sessionId) ?? [];
    this.history.delete(sessionId); // re-insert to keep LRU order
    items.push({ role, content });
    this.history.set(sessionId, items.slice(-this.cfg.historySize * 2));
    while (this.history.size > MAX_TRACKED_SESSIONS) this.history.delete(this.history.keys().next().value!);
  }

  forget(sessionId: string): void {
    this.history.delete(sessionId);
  }

  async reply(sessionId: string, content: string): Promise<string | undefined> {
    const messages: ChatMessage[] = [
      ...(this.cfg.payload ? [{ role: "system" as const, content: this.cfg.payload }] : []),
      ...(this.history.get(sessionId) ?? []),
      { role: "user", content },
    ];
    try {
      const response = await this.client.chat.completions.create({ model: this.cfg.model, messages });
      const answer = response.choices[0]?.message.content?.trim();
      if (!answer) return undefined;
      this.remember(sessionId, "user", content);
      this.remember(sessionId, "assistant", answer);
      return answer;
    } catch (err) {
      log.error(`AI request failed for ${sessionId}: ${describeError(err)}`);
      return undefined;
    }
  }
}
