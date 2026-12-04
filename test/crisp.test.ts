import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "../src/config.js";
import { CrispService, withRetry } from "../src/crisp.js";

afterEach(() => vi.unstubAllGlobals());

describe("CrispService (official SDK)", () => {
  it("sends operator messages in the expected shape and returns the fingerprint", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: false, reason: "dispatched", data: { fingerprint: 42 } }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const fp = await new CrispService("ident", "secret", "web1").sendText("session_1", "hi", "Agent");
    expect(fp).toBe(42);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://api.crisp.chat/v1/website/web1/conversation/session_1/message");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Crisp-Tier"]).toBe("plugin");
    expect(headers.Authorization).toMatch(/^Basic /);
    expect(JSON.parse(String(init.body))).toEqual({ type: "text", from: "operator", origin: "chat", content: "hi", user: { nickname: "Agent" } });
  });

  it("reports credential problems clearly", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: true, reason: "error", data: { message: "not_allowed" } }), { status: 403 })));
    const err = await new CrispService("i", "k", "w").verify().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError); // exit code 2: restarting cannot fix it
    expect(String(err)).toMatch(/rejected.*403/);
  });

  it("retries 429 and 503 but not other errors (L2)", async () => {
    let calls = 0;
    const flaky = async () => {
      calls++;
      if (calls < 3) throw { reason: "error", code: calls === 1 ? 429 : 503 };
      return "ok";
    };
    expect(await withRetry(flaky, [0, 0, 0])).toBe("ok");
    expect(calls).toBe(3);

    calls = 0;
    const broken = async () => {
      calls++;
      throw { reason: "error", code: 400 };
    };
    await expect(withRetry(broken, [0, 0, 0])).rejects.toMatchObject({ code: 400 });
    expect(calls).toBe(1);

    calls = 0;
    const down = async () => {
      calls++;
      throw { reason: "error", code: 503 };
    };
    await expect(withRetry(down, [0, 0])).rejects.toMatchObject({ code: 503 });
    expect(calls).toBe(3); // first try + 2 retries
  });
});
