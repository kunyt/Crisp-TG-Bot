import { describe, expect, it } from "vitest";
import { WEBSITE, makeBridge, visitor } from "./fakes.js";

describe("Bridge", () => {
  it("creates exactly one topic for concurrent first messages, in order", async () => {
    const { bridge, telegram } = makeBridge();
    await Promise.all([0, 1, 2, 3, 4].map((i) => bridge.onVisitorMessage(visitor(`m${i}`, { fp: i }))));
    expect(telegram.calls.filter((c) => c[0] === "createForumTopic")).toEqual([["createForumTopic", "Alice"]]);
    const texts = telegram.texts();
    expect(texts[0]).toContain("Crisp 会话");
    expect(texts.slice(1)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
  });

  it("escapes visitor HTML", async () => {
    const { bridge, telegram } = makeBridge();
    await bridge.onVisitorMessage(visitor("a<b> & <script>"));
    expect(telegram.texts().at(-1)).toBe("a&lt;b&gt; &amp; &lt;script&gt;");
    expect(telegram.texts()[0]).toContain("&lt;Pro&gt;");
  });

  it("ignores other websites", async () => {
    const { bridge, telegram } = makeBridge();
    await bridge.onVisitorMessage({ ...visitor("x"), website_id: "other" });
    expect(telegram.calls).toEqual([]);
  });

  it("uses keyword replies, then AI, and pauses AI when a human replies", async () => {
    const { bridge, crisp, store } = makeBridge({ env: { OPENAI_DEFAULT_ENABLED: "true" }, ai: true, rules: { 价格: "见官网" } });
    await bridge.onVisitorMessage(visitor("价格多少"));
    expect(crisp.sent.at(-1)).toEqual(["session_abc", "见官网", "智能客服"]);

    await bridge.onVisitorMessage(visitor("怎么退款"));
    expect(crisp.sent.at(-1)?.[1]).toBe("AI:怎么退款");
    expect(store.get("session_abc")!.aiEnabled).toBe(true);

    await bridge.operatorText(store.get("session_abc")!, "我来处理", "Bob");
    expect(crisp.sent.at(-1)).toEqual(["session_abc", "我来处理", "人工客服"]);
    expect(store.get("session_abc")!.aiEnabled).toBe(false);

    await bridge.onVisitorMessage(visitor("好的"));
    expect(crisp.sent.at(-1)?.[1]).toBe("我来处理"); // no further AI answer
  });

  it("fills the operator name template", async () => {
    const { bridge, crisp, store } = makeBridge({ env: { CRISP_OPERATOR_NAME: "客服 {name}" } });
    await bridge.onVisitorMessage(visitor("hi"));
    await bridge.operatorText(store.get("session_abc")!, "hello", "Bob");
    expect(crisp.sent.at(-1)?.[2]).toBe("客服 Bob");
  });

  it("recreates a deleted topic", async () => {
    const { bridge, telegram, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("first"));
    const oldTopic = store.get("session_abc")!.topicId;
    telegram.deletedTopics.add(oldTopic);
    await bridge.onVisitorMessage(visitor("second"));
    const fresh = store.get("session_abc")!;
    expect(fresh.topicId).not.toBe(oldTopic);
    expect(telegram.calls.at(-1)).toEqual(["sendMessage", fresh.topicId, "second"]);
  });

  it("mirrors dashboard replies but skips its own echoes", async () => {
    const { bridge, telegram, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    await bridge.operatorText(store.get("session_abc")!, "from tg", "Bob");
    const echo = {
      website_id: WEBSITE, session_id: "session_abc", inbox_id: null, from: "operator", origin: "chat",
      type: "text", content: "from tg", fingerprint: 1, timestamp: 0, user: { nickname: "人工客服" },
    } as const;
    const before = telegram.calls.length;
    await bridge.onOperatorMessage(echo);
    expect(telegram.calls.length).toBe(before);

    await bridge.onOperatorMessage({ ...echo, content: "from <dashboard>", fingerprint: 999, user: { nickname: "Carol" } });
    expect(telegram.texts().at(-1)).toContain("Carol");
    expect(telegram.texts().at(-1)).toContain("from &lt;dashboard&gt;");
  });

  it("sends images as photos and falls back to links for other files", async () => {
    const { bridge, telegram } = makeBridge();
    await bridge.onVisitorMessage(visitor({ name: "pic.png", url: "https://x/p.png", type: "image/png" }, { type: "file" }));
    expect(telegram.calls.at(-1)?.[0]).toBe("sendPhoto");
    await bridge.onVisitorMessage(visitor({ name: "a.zip", url: "https://x/a.zip", type: "application/zip" }, { type: "file" }));
    expect(telegram.texts().at(-1)).toContain('href="https://x/a.zip"');
  });

  it("closes the topic once on resolve and reopens on new messages", async () => {
    const { bridge, telegram, crisp, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    await bridge.resolve(store.get("session_abc")!);
    await bridge.onSessionState({ website_id: WEBSITE, session_id: "session_abc", inbox_id: null, state: "resolved" });
    expect(telegram.calls.filter((c) => c[0] === "closeForumTopic")).toHaveLength(1);
    expect(crisp.states).toEqual([["session_abc", "resolved"]]);
    await bridge.onVisitorMessage(visitor("again"));
    expect(store.get("session_abc")!.topicClosed).toBe(false);
  });

  it("expires idle sessions", async () => {
    const { bridge, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    store.update("session_abc", { lastActivity: 0 });
    expect(await bridge.expireIdleSessions(30)).toBe(1);
    expect(store.get("session_abc")).toBeUndefined();
  });
});
