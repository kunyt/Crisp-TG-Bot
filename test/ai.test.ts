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
    expect(await ai.reply("s", "q1")).toBe("answer 1");
    expect(await ai.reply("s", "q2")).toBe("answer 2");
    expect(bodies[1]!.model).toBe("m");
    expect(bodies[1]!.messages.map((m) => m.content)).toEqual(["be nice", "q1", "answer 1", "q2"]);
  });

  it("returns undefined when the API fails", async () => {
    const fetch = async () => new Response("boom", { status: 500 });
    const client = new OpenAI({ apiKey: "sk", baseURL: "https://llm.example/v1", fetch, maxRetries: 0 }) as unknown as ChatClient;
    expect(await new AIResponder(cfg, client).reply("s", "hi")).toBeUndefined();
  });
});
