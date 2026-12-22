import { describe, expect, it } from "vitest";
import { WEBSITE, badRequest, makeBridge, visitor } from "./fakes.js";

describe("Bridge", () => {
  it("creates exactly one topic for concurrent first messages, in order", async () => {
    const { bridge, telegram } = makeBridge();
    await Promise.all([0, 1, 2, 3, 4].map((i) => bridge.onVisitorMessage(visitor(`m${i}`, { fp: i }))));
    expect(telegram.calls.filter((c) => c[0] === "createForumTopic")).toEqual([["createForumTopic", "Alice"]]);
    const texts = telegram.texts();
    expect(texts[0]).toContain("Crisp 会话");
    // Messages that arrive together are merged into one Telegram send, in order.
    expect(texts.slice(1)).toEqual(["m0\nm1\nm2\nm3\nm4"]);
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
    const { bridge, crisp, store } = makeBridge({ env: { OPENAI_DEFAULT_ENABLED: "true", OPENAI_MODE: "auto" }, ai: true, rules: { 价格: "见官网" } });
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

describe("Visitor delivery", () => {
  it("marks messages read only after they reached Telegram, and retries failed ones", async () => {
    const { bridge, telegram, crisp, store } = makeBridge();
    await bridge.catchUp(); // on connect: starts tracking
    await bridge.onVisitorMessage(visitor("hello", { fp: 1 })); // creates the topic
    expect(crisp.read).toEqual([["session_abc", [1]]]);

    telegram.failSends = 1;
    await bridge.onVisitorMessage(visitor("lost?", { fp: 2, ts: Date.now() }));
    expect(crisp.read).toHaveLength(1); // not marked read
    expect(store.wasForwarded("session_abc", 2)).toBe(false);
    expect(bridge.needsCatchUp).toBe(true);

    // The retry finds it in the history and forwards it once.
    crisp.conversations = [{ session_id: "session_abc", updated_at: Date.now() }];
    crisp.history.set("session_abc", [
      { from: "user", type: "text", content: "hello", fingerprint: 1, timestamp: Date.now() - 1000 },
      { from: "user", type: "text", content: "lost?", fingerprint: 2, timestamp: Date.now() },
      { from: "operator", type: "text", content: "reply", fingerprint: 3, timestamp: Date.now() },
    ]);
    expect(await bridge.catchUp()).toBe(1);
    expect(telegram.texts().at(-1)).toMatch(/^<i>\[补发 .*\]<\/i> lost\?$/);
    expect(crisp.read.at(-1)).toEqual(["session_abc", [2]]);
    expect(bridge.needsCatchUp).toBe(false);

    // A late duplicate RTM event is not forwarded again.
    const sends = telegram.texts().length;
    await bridge.onVisitorMessage(visitor("lost?", { fp: 2 }));
    expect(telegram.texts()).toHaveLength(sends);
  });

  it("starts tracking on first run without replaying history", async () => {
    const { bridge, crisp, telegram, store } = makeBridge();
    crisp.conversations = [{ session_id: "s1", updated_at: Date.now() }];
    crisp.history.set("s1", [{ from: "user", type: "text", content: "old", fingerprint: 7, timestamp: Date.now() }]);
    expect(await bridge.catchUp()).toBe(0);
    expect(telegram.calls).toEqual([]);
    expect(Number(store.getMeta("visitor_delivered_until_ms"))).toBeGreaterThan(0);
  });

  it("replays messages missed while disconnected, without auto-answering old ones", async () => {
    const { bridge, crisp, telegram, store } = makeBridge({ rules: { 价格: "见官网" } });
    const now = Date.now();
    store.setMeta("visitor_delivered_until_ms", String(now - 3_600_000)); // went offline an hour ago
    crisp.conversations = [
      { session_id: "s1", updated_at: now },
      { session_id: "s2", updated_at: now - 86_400_000 }, // untouched since before the outage
    ];
    crisp.history.set("s1", [
      { from: "user", type: "text", content: "价格 a", fingerprint: 1, timestamp: now - 1_800_000 },
      { from: "user", type: "text", content: "价格 b", fingerprint: 2, timestamp: now - 1_700_000 },
    ]);
    crisp.history.set("s2", [{ from: "user", type: "text", content: "ancient", fingerprint: 3, timestamp: now - 86_400_000 }]);

    expect(await bridge.catchUp()).toBe(2);
    const texts = telegram.texts();
    expect(texts.at(-1)).toMatch(/补发.*价格 a\n.*补发.*价格 b$/s);
    expect(texts.join()).not.toContain("ancient");
    expect(crisp.sent).toEqual([]); // 30-minute-old questions get no keyword reply
    expect(Number(store.getMeta("visitor_delivered_until_ms"))).toBeGreaterThanOrEqual(now);
  });

  it("does not advance the marker while the Crisp socket is down", async () => {
    let connected = false;
    const { bridge, store } = makeBridge({ connected: () => connected });
    store.setMeta("visitor_delivered_until_ms", "1000");
    await bridge.onVisitorMessage(visitor("hi"));
    bridge.checkpoint();
    expect(store.getMeta("visitor_delivered_until_ms")).toBe("1000");
    connected = true;
    bridge.checkpoint();
    expect(Number(store.getMeta("visitor_delivered_until_ms"))).toBeGreaterThan(1000);
  });
});

describe("AI review (M5) and safe links (M1)", () => {
  it("keeps drafts out of the AI context until they are sent", async () => {
    const { bridge, ai, telegram } = makeBridge({ env: { OPENAI_DEFAULT_ENABLED: "true" }, ai: true });
    await bridge.onVisitorMessage(visitor("q"));
    expect(ai!.retracted).toEqual([["session_abc", "AI:q"]]);
    expect(ai!.remembered.filter(([, role]) => role === "assistant")).toEqual([]);
    const id = Number(/send:(\d+)/.exec(JSON.stringify(telegram.lastMarkup))?.[1]);
    await bridge.sendDraft(id);
    expect(ai!.remembered.at(-1)).toEqual(["session_abc", "assistant", "AI:q"]);
  });

  it("posts AI answers as drafts and sends them only when approved, once", async () => {
    const { bridge, crisp, telegram, store } = makeBridge({ env: { OPENAI_DEFAULT_ENABLED: "true" }, ai: true });
    await bridge.onVisitorMessage(visitor("能退款吗"));
    expect(crisp.sent).toEqual([]); // nothing reached the visitor
    const draft = telegram.calls.at(-1)!;
    expect(draft[2]).toContain("AI 草稿");
    expect(draft[2]).toContain("AI:能退款吗");

    const id = Number(/send:(\d+)/.exec(JSON.stringify(telegram.lastMarkup))?.[1]);
    expect(await bridge.sendDraft(id)).toBe(true);
    expect(crisp.sent).toEqual([["session_abc", "AI:能退款吗", "智能客服"]]);
    expect(await bridge.sendDraft(id)).toBe(false); // second click
    expect(bridge.dropDraft(id)).toBe(false);
    expect(store.getDraft(id)).toBeUndefined();
  });

  it("keeps a draft when Crisp refuses it, and drafts blocked words even in auto mode", async () => {
    const { bridge, crisp, ai, telegram } = makeBridge({
      env: { OPENAI_DEFAULT_ENABLED: "true", OPENAI_MODE: "auto", OPENAI_BLOCKED_WORDS: "退款,refund" },
      ai: true,
    });
    ai!.answer = "可以全额退款";
    await bridge.onVisitorMessage(visitor("能退吗"));
    expect(crisp.sent).toEqual([]);
    expect(telegram.texts().at(-1)).toContain("屏蔽词「退款」");

    const id = Number(/send:(\d+)/.exec(JSON.stringify(telegram.lastMarkup))?.[1]);
    crisp.sendText = async () => {
      throw new Error("crisp down");
    };
    await expect(bridge.sendDraft(id)).rejects.toThrow("crisp down");
    expect(bridge.dropDraft(id)).toBe(true); // still there after the failure
  });

  it("tells operators once when the AI limit is reached", async () => {
    const { bridge, ai, telegram } = makeBridge({ env: { OPENAI_DEFAULT_ENABLED: "true" }, ai: true });
    ai!.limited = "已达今日 AI 调用上限（1 次）";
    await bridge.onVisitorMessage(visitor("a"));
    await bridge.onVisitorMessage(visitor("b"));
    expect(telegram.texts().filter((t) => t.includes("AI 未回复"))).toHaveLength(1);
  });

  it("shows the real host of visitor files and never links other schemes", async () => {
    const { bridge, telegram } = makeBridge();
    await bridge.onVisitorMessage(visitor({ name: "invoice.pdf", url: 'https://evil.example/a.zip"x', type: "application/zip" }, { type: "file" }));
    expect(telegram.texts().at(-1)).toContain("（来自 evil.example）");
    expect(telegram.texts().at(-1)).not.toContain('a.zip"x');
    await bridge.onVisitorMessage(visitor({ name: "pay", url: "javascript:alert(1)" }, { type: "file" }));
    expect(telegram.texts().at(-1)).not.toContain("<a ");
  });
});

describe("Low-severity fixes", () => {
  it("does not mirror its own reply even when Crisp answers slowly (L1)", async () => {
    const { bridge, crisp, telegram, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    let respond!: (fp: number) => void;
    crisp.sendText = (() => new Promise<number>((resolve) => (respond = resolve))) as never;
    const sending = bridge.operatorText(store.get("session_abc")!, "slow reply", "Bob");
    const before = telegram.calls.length;
    // The RTM echo arrives before the HTTP response that carries the fingerprint.
    const echo = bridge.onOperatorMessage({
      website_id: WEBSITE, session_id: "session_abc", from: "operator", origin: "chat", type: "text",
      content: "slow reply", fingerprint: 777, timestamp: 0, user: { nickname: "人工客服" },
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 20));
    respond(777);
    await Promise.all([sending, echo]);
    expect(telegram.calls.length).toBe(before);
  });

  it("unpins the old header when /info posts a new one (L7)", async () => {
    const { bridge, telegram, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    const old = store.get("session_abc")!.headerMessageId!;
    await bridge.repostHeader(store.get("session_abc")!);
    expect(store.get("session_abc")!.headerMessageId).not.toBe(old);
    expect(telegram.calls).toContainEqual(["unpinChatMessage", old]);
  });

  it("waits for in-flight work before shutdown (L10)", async () => {
    const { bridge, crisp, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    let respond!: (fp: number) => void;
    crisp.sendText = (() => new Promise<number>((resolve) => (respond = resolve))) as never;
    void bridge.operatorText(store.get("session_abc")!, "reply", "Bob");
    expect(await bridge.idle(30)).toBe(false); // still sending
    respond(1);
    expect(await bridge.idle(1000)).toBe(true);
  });
});

describe("Catch-up robustness", () => {
  it("pages back through long histories and replays everything in order", async () => {
    const { bridge, crisp, telegram, store } = makeBridge();
    const now = Date.now();
    store.setMeta("visitor_delivered_until_ms", String(now - 3_600_000));
    crisp.conversations = [{ session_id: "s1", updated_at: now }];
    crisp.history.set("s1", [
      ...[1, 2].map((i) => ({ from: "user" as const, type: "text" as const, content: `old${i}`, fingerprint: 100 + i, timestamp: now - 86_400_000 + i })),
      ...[1, 2, 3, 4, 5, 6, 7].map((i) => ({ from: "user" as const, type: "text" as const, content: `m${i}`, fingerprint: i, timestamp: now - 1_800_000 + i * 1000 })),
    ]);
    expect(await bridge.catchUp()).toBe(7); // three pages of three
    const replayed = telegram.texts().at(-1)!.split("\n").map((line) => line.replace(/^.*<\/i> /, ""));
    expect(replayed).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
  });

  it("still finds recent conversations when Crisp lists them oldest first", async () => {
    const { bridge, crisp } = makeBridge();
    const now = Date.now();
    bridge.store.setMeta("visitor_delivered_until_ms", String(now - 3_600_000));
    crisp.conversations = [
      { session_id: "old", updated_at: now - 86_400_000 },
      { session_id: "s1", updated_at: now },
    ];
    crisp.history.set("s1", [{ from: "user", type: "text", content: "hi", fingerprint: 1, timestamp: now - 60_000 }]);
    expect(await bridge.catchUp()).toBe(1);
  });
});

describe("Topics deleted in Telegram and /delete", () => {
  const resolved = { website_id: WEBSITE, session_id: "session_abc", inbox_id: null, state: "resolved" } as const;
  const dashboardReply = {
    website_id: WEBSITE, session_id: "session_abc", inbox_id: null, from: "operator", origin: "chat",
    type: "text", content: "from the dashboard", fingerprint: 4242, timestamp: 0, user: { nickname: "Carol" },
  } as const;
  const created = (telegram: { calls: unknown[][] }) => telegram.calls.filter((c) => c[0] === "createForumTopic").length;

  it("does not bring back a deleted topic when Crisp resolves the conversation", async () => {
    const { bridge, telegram, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    telegram.deletedTopics.add(store.get("session_abc")!.topicId);
    await bridge.onSessionState(resolved);
    expect(created(telegram)).toBe(1);
    expect(store.get("session_abc")).toBeUndefined(); // forgotten

    // The visitor writing again is what opens a new topic.
    await bridge.onVisitorMessage(visitor("back again"));
    expect(created(telegram)).toBe(2);
    expect(telegram.texts().at(-1)).toBe("back again");
  });

  it("does not bring back a deleted topic for a dashboard reply or a profile update", async () => {
    const { bridge, telegram, store } = makeBridge();
    bridge.echoWaitMs = 0;
    await bridge.onVisitorMessage(visitor("hi"));
    telegram.deletedTopics.add(store.get("session_abc")!.topicId);
    // Like Telegram: the header message went away with the topic, so the bridge tries to repost it.
    telegram.editMessageText = async () => {
      throw badRequest("message to edit not found", "editMessageText");
    };
    await bridge.onSessionUpdated({ website_id: WEBSITE, session_id: "session_abc", inbox_id: null });
    expect(store.get("session_abc")).toBeUndefined();
    expect(created(telegram)).toBe(1);
    await bridge.onOperatorMessage(dashboardReply);
    expect(created(telegram)).toBe(1);
    expect(store.get("session_abc")).toBeUndefined();
  });

  it("mirrors dashboard replies silently", async () => {
    const { bridge, telegram } = makeBridge();
    bridge.echoWaitMs = 0;
    await bridge.onVisitorMessage(visitor("hi"));
    expect(telegram.lastOptions.disable_notification).toBeUndefined(); // visitor messages do ring
    await bridge.onOperatorMessage(dashboardReply);
    expect(telegram.texts().at(-1)).toContain("from the dashboard");
    expect(telegram.lastOptions.disable_notification).toBe(true);
  });

  it("copies automatic replies silently, but rings when one could not be sent", async () => {
    const { bridge, telegram, crisp } = makeBridge({ rules: { 价格: "见官网", 退款: "请稍等" } });
    await bridge.onVisitorMessage(visitor("价格"));
    expect(telegram.texts().at(-1)).toContain("见官网");
    expect(telegram.lastOptions.disable_notification).toBe(true);
    crisp.sendText = async () => {
      throw new Error("HTTP 500");
    };
    await bridge.onVisitorMessage(visitor("退款"));
    expect(telegram.texts().at(-1)).toContain("发送失败");
    expect(telegram.lastOptions.disable_notification).toBeUndefined();
  });

  it("closes the topic silently when Crisp resolves the conversation", async () => {
    const { bridge, telegram } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    await bridge.onSessionState(resolved);
    expect(telegram.texts().at(-1)).toContain("已解决");
    expect(telegram.lastOptions.disable_notification).toBe(true);
    expect(telegram.calls.at(-1)?.[0]).toBe("closeForumTopic");
  });

  it("/delete resolves in Crisp, deletes the topic and forgets the conversation", async () => {
    const { bridge, telegram, crisp, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    const topic = store.get("session_abc")!.topicId;
    expect(await bridge.deleteConversation(store.get("session_abc")!)).toBe("deleted");
    expect(crisp.states).toEqual([["session_abc", "resolved"]]);
    expect(telegram.calls.at(-1)).toEqual(["deleteForumTopic", topic]);
    expect(store.get("session_abc")).toBeUndefined();
    // Crisp's own "resolved" event that follows finds nothing to do.
    const before = telegram.calls.length;
    await bridge.onSessionState(resolved);
    expect(telegram.calls.length).toBe(before);
  });

  it("/delete changes nothing when Crisp refuses", async () => {
    const { bridge, telegram, crisp, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    crisp.setState = async () => {
      throw new Error("lacks a required scope (HTTP 403)");
    };
    await expect(bridge.deleteConversation(store.get("session_abc")!)).rejects.toThrow(/403/);
    expect(telegram.calls.some((c) => c[0] === "deleteForumTopic")).toBe(false);
    expect(store.get("session_abc")).toBeDefined();
  });

  it("/delete closes the topic instead when the bot may not delete it", async () => {
    const { bridge, telegram, store } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    telegram.failDelete = "not enough rights to delete the topic";
    const result = await bridge.deleteConversation(store.get("session_abc")!);
    expect(result).toEqual({ closedInstead: expect.stringContaining("not enough rights") });
    expect(telegram.calls.at(-1)?.[0]).toBe("closeForumTopic");
    expect(store.get("session_abc")?.topicClosed).toBe(true);
  });
});

describe("Files attached to a text message", () => {
  const screenshot = { name: "shot.jpg", type: "image/jpeg", url: "https://storage.crisp.chat/users/upload/shot.jpg" };

  it("forwards the text and then the screenshot a visitor sent with it", async () => {
    const { bridge, telegram, crisp } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    await bridge.onVisitorMessage({ ...visitor("look at this (", { fp: 77 }), attachments: [screenshot] });
    const topic = telegram.calls.filter((c) => c[0] === "sendMessage").at(-1)![1];
    expect(telegram.calls.slice(-2)).toEqual([
      ["sendMessage", topic, "look at this ("],
      ["sendPhoto", topic, screenshot.url],
    ]);
    expect(crisp.read.flatMap(([, fps]) => fps)).toContain(77);
  });

  it("forwards an attachment sent without text, and posts other files as links", async () => {
    const { bridge, telegram } = makeBridge();
    await bridge.onVisitorMessage(visitor("hi"));
    const before = telegram.calls.length;
    const pdf = { name: "log.pdf", type: "application/pdf", url: "https://storage.crisp.chat/users/upload/log.pdf" };
    await bridge.onVisitorMessage({ ...visitor("", { fp: 78 }), attachments: [screenshot, pdf] });
    const added = telegram.calls.slice(before);
    expect(added[0]?.[0]).toBe("sendPhoto");
    // The fake refuses documents by URL, so the bridge falls back to a link.
    expect(added.at(-1)?.[0]).toBe("sendMessage");
    expect(String(added.at(-1)?.[2])).toContain("log.pdf");
    expect(added.filter((c) => c[0] === "sendMessage" && c[2] === "")).toEqual([]);
  });

  it("keeps attachments when replaying messages missed while disconnected", async () => {
    const { bridge, crisp, telegram, store } = makeBridge();
    const now = Date.now();
    store.setMeta("visitor_delivered_until_ms", String(now - 3_600_000));
    crisp.conversations = [{ session_id: "s1", updated_at: now }];
    crisp.history.set("s1", [
      { from: "user", type: "text", content: "see", fingerprint: 5, timestamp: now - 1_000, attachments: [screenshot] },
    ]);
    expect(await bridge.catchUp()).toBe(1);
    expect(telegram.calls.at(-1)?.[0]).toBe("sendPhoto");
    expect(telegram.texts().at(-1)).toMatch(/补发.*see/s);
  });

  it("mirrors files attached to a dashboard reply", async () => {
    const { bridge, telegram } = makeBridge();
    bridge.echoWaitMs = 0;
    await bridge.onVisitorMessage(visitor("hi"));
    await bridge.onOperatorMessage({
      website_id: WEBSITE, session_id: "session_abc", inbox_id: null, from: "operator", origin: "chat",
      type: "text", content: "here you go", fingerprint: 4343, timestamp: 0, user: { nickname: "Carol" },
      attachments: [screenshot],
    } as never);
    expect(telegram.texts().at(-1)).toContain("here you go");
    expect(telegram.calls.at(-1)).toEqual(["sendPhoto", expect.anything(), screenshot.url]);
  });
});
