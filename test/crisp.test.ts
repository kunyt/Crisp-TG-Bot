import { afterEach, describe, expect, it, vi } from "vitest";
import { CrispService } from "../src/crisp.js";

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
    await expect(new CrispService("i", "k", "w").verify()).rejects.toThrow(/Crisp credential check failed.*403/);
  });
});
