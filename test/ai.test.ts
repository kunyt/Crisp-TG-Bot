import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { AIResponder, type ChatClient } from "../src/ai.js";
import { loadConfig } from "../src/config.js";
import { BASE_ENV } from "./fakes.js";

const cfg = loadConfig(undefined, { ...BASE_ENV, OPENAI_APIKEY: "sk-test", OPENAI_MODEL: "m", OPENAI_PAYLOAD: "be nice", OPENAI_HISTORY_SIZE: "2" }).openai;

describe("AIResponder with the real openai SDK", () => {
  it("sends system prompt + history and parses the answer", async () => {
    const bodies: { model: string; messages: { content: string }[] }[] = [];
    const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const message = { role: "assistant", content: `answer ${bodies.length}` };
      return new Response(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, finish_reason: "stop", message }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const client = new OpenAI({ apiKey: "sk-test", baseURL: "https://llm.example/v1", fetch }) as unknown as ChatClient;
    const ai = new AIResponder(cfg, client);
    expect(await ai.reply("s", "q1")).toEqual({ answer: "answer 1" });
    expect(await ai.reply("s", "q2")).toEqual({ answer: "answer 2" });
    expect(bodies[1]!.model).toBe("m");
    expect(bodies[1]!.messages.map((m) => m.content)).toEqual(["be nice", "q1", "answer 1", "q2"]);
  });

  it("returns undefined when the API fails", async () => {
    const fetch = async () => new Response("boom", { status: 500 });
    const client = new OpenAI({ apiKey: "sk", baseURL: "https://llm.example/v1", fetch, maxRetries: 0 }) as unknown as ChatClient;
    expect(await new AIResponder(cfg, client).reply("s", "hi")).toEqual({ failed: true });
  });
});

describe("AI limits (M4)", () => {
  const fake = () => {
    const bodies: Record<string, unknown>[] = [];
    const client: ChatClient = {
      chat: {
        completions: {
          create: async (body) => {
            bodies.push(body);
            return { choices: [{ message: { content: "ok" } }] };
          },
        },
      },
    };
    return { bodies, client };
  };

  it("caps answers per conversation per hour and per day", async () => {
    const limits = loadConfig(undefined, {
      ...BASE_ENV,
      OPENAI_APIKEY: "sk",
      OPENAI_SESSION_HOURLY_LIMIT: "2",
      OPENAI_DAILY_LIMIT: "3",
    }).openai;
    let t = Date.parse("2026-12-04T10:00:00");
    const { client } = fake();
    const ai = new AIResponder(limits, client, () => t);
    expect(await ai.reply("a", "1")).toEqual({ answer: "ok" });
    expect(await ai.reply("a", "2")).toEqual({ answer: "ok" });
    expect(await ai.reply("a", "3")).toHaveProperty("limited", expect.stringContaining("每小时"));
    expect(await ai.reply("b", "1")).toEqual({ answer: "ok" });
    expect(await ai.reply("c", "1")).toHaveProperty("limited", expect.stringContaining("今日"));
    t += 3_600_001;
    expect(await ai.reply("c", "1")).toHaveProperty("limited"); // still the same day
    t += 86_400_000;
    expect(await ai.reply("c", "1")).toEqual({ answer: "ok" });
  });

  it("truncates long input and caps the answer length", async () => {
    const limits = loadConfig(undefined, {
      ...BASE_ENV,
      OPENAI_APIKEY: "sk",
      OPENAI_BASEURL: "https://api.deepseek.com",
      OPENAI_MAX_INPUT_CHARS: "10",
      OPENAI_MAX_TOKENS: "100",
    }).openai;
    const { bodies, client } = fake();
    await new AIResponder(limits, client).reply("s", "x".repeat(5000));
    const body = bodies[0] as { messages: { content: string }[]; max_tokens?: number };
    expect(body.messages.at(-1)!.content).toBe(`${"x".repeat(10)}…`);
    expect(body.max_tokens).toBe(100);

    const openai = loadConfig(undefined, { ...BASE_ENV, OPENAI_APIKEY: "sk", OPENAI_MAX_TOKENS: "50" }).openai;
    const second = fake();
    await new AIResponder(openai, second.client).reply("s", "hi");
    expect(second.bodies[0]).toMatchObject({ max_completion_tokens: 50 });
    expect(second.bodies[0]).not.toHaveProperty("max_tokens");
  });
});

describe("AI history and drafts", () => {
  it("retracts an unsent answer from the context", async () => {
    const limits = loadConfig(undefined, { ...BASE_ENV, OPENAI_APIKEY: "sk" }).openai;
    const bodies: { messages: { role: string; content: string }[] }[] = [];
    const client: ChatClient = {
      chat: {
        completions: {
          create: async (body) => {
            bodies.push(body);
            return { choices: [{ message: { content: `answer ${bodies.length}` } }] };
          },
        },
      },
    };
    const ai = new AIResponder(limits, client);
    await ai.reply("s", "q1");
    ai.retract("s", "answer 1"); // the draft was never sent
    await ai.reply("s", "q2");
    expect(bodies[1]!.messages.map((m) => m.content)).toEqual(["q1", "q2"]);
  });
});
