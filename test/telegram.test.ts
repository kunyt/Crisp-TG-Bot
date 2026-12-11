import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { describe, expect, it } from "vitest";
import { AccessControl } from "../src/access.js";
import { registerHandlers, updateKey } from "../src/telegram.js";
import { makeBridge, visitor } from "./fakes.js";

const GROUP = -1001;

/** A real grammY bot whose API calls are recorded instead of sent. */
function setup(env: Record<string, string> = {}, ai = false) {
  const parts = makeBridge({ env, ai });
  const bot = new Bot("123:abc", {
    botInfo: {
      id: 123, is_bot: true, first_name: "bot", username: "bot", can_join_groups: true,
      can_read_all_group_messages: true, supports_inline_queries: false, can_connect_to_business: false,
      has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    } as never,
  });
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    const result = method === "getChatAdministrators" ? [{ status: "administrator", user: { id: 1, is_bot: false } }] : true;
    return { ok: true, result } as never;
  });
  const access = new AccessControl(bot.api, GROUP, parts.bridge.cfg.bot);
  registerHandlers(bot, parts.bridge, access);
  let nextId = 1;
  const message = (from: number, text: string, thread?: number): Update => ({
    update_id: nextId++,
    message: {
      message_id: nextId++, date: 0, text,
      chat: { id: GROUP, type: "supergroup", title: "g", is_forum: true },
      from: { id: from, is_bot: false, first_name: `u${from}` },
      ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}),
    } as never,
  });
  const replies = () => calls.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text));
  return { ...parts, bot, calls, message, replies };
}

describe("Telegram handlers", () => {
  it("only lets group admins reply to visitors by default (M2)", async () => {
    const { bot, bridge, crisp, store, message, replies } = setup();
    await bridge.onVisitorMessage(visitor("hi"));
    const topic = store.get("session_abc")!.topicId;

    await bot.handleUpdate(message(2, "I am not an admin", topic));
    expect(crisp.sent).toEqual([]);
    expect(replies().at(-1)).toContain("只有群管理员");
    await bot.handleUpdate(message(2, "again", topic));
    expect(replies().filter((r) => r.includes("只有群管理员"))).toHaveLength(1); // not repeated

    await bot.handleUpdate(message(1, "hello from admin", topic));
    expect(crisp.sent.at(-1)?.[1]).toBe("hello from admin");
  });

  it("warns instead of silently dropping replies in topics without a conversation (M9)", async () => {
    const { bot, crisp, message, replies } = setup();
    await bot.handleUpdate(message(1, "anyone there?", 4242));
    expect(crisp.sent).toEqual([]);
    expect(replies().at(-1)).toContain("没有关联访客会话");
    await bot.handleUpdate(message(1, "general chat")); // General topic: ignored quietly
    expect(replies()).toHaveLength(1);
  });

  it("sends an AI draft when an admin presses the button (M5)", async () => {
    const { bot, bridge, crisp, telegram, calls } = setup({ OPENAI_DEFAULT_ENABLED: "true" }, true);
    await bridge.onVisitorMessage(visitor("q"));
    const data = /"(draft:send:\d+)"/.exec(JSON.stringify(telegram.lastMarkup))![1]!;
    const press = (from: number): Update => ({
      update_id: 900 + from,
      callback_query: {
        id: `cb${from}`, chat_instance: "x", data,
        from: { id: from, is_bot: false, first_name: `u${from}` },
        message: { message_id: 5, date: 0, chat: { id: GROUP, type: "supergroup", title: "g" }, text: "🤖 AI 草稿\nAI:q" },
      } as never,
    });
    await bot.handleUpdate(press(2));
    expect(crisp.sent).toEqual([]);
    await bot.handleUpdate(press(1));
    expect(crisp.sent).toEqual([["session_abc", "AI:q", "智能客服"]]);
    expect(calls.find((c) => c.method === "editMessageText")?.payload.text).toContain("已由 u1 确认发送");
  });

  it("/delete asks first and deletes only when an admin confirms", async () => {
    const { bot, bridge, crisp, telegram, store, calls, message } = setup();
    await bridge.onVisitorMessage(visitor("hi"));
    const topic = store.get("session_abc")!.topicId;
    const command = message(1, "/delete", topic);
    (command.message as { entities?: unknown }).entities = [{ type: "bot_command", offset: 0, length: 7 }];
    await bot.handleUpdate(command);
    const question = calls.filter((c) => c.method === "sendMessage").at(-1)!.payload;
    expect(String(question.text)).toContain("无法恢复");
    expect(JSON.stringify(question.reply_markup)).toContain("del:session_abc");
    expect(crisp.states).toEqual([]); // nothing happens before the button is pressed

    const press = (from: number, data: string): Update => ({
      update_id: 700 + from,
      callback_query: {
        id: `del${from}`, chat_instance: "x", data,
        from: { id: from, is_bot: false, first_name: `u${from}` },
        message: {
          message_id: 6, date: 0, text: "确定删除这个会话话题吗？", message_thread_id: topic, is_topic_message: true,
          chat: { id: GROUP, type: "supergroup", title: "g", is_forum: true },
        },
      } as never,
    });
    await bot.handleUpdate(press(2, "del:session_abc")); // not an admin
    expect(crisp.states).toEqual([]);
    await bot.handleUpdate(press(1, "del:cancel"));
    expect(crisp.states).toEqual([]);
    expect(store.get("session_abc")).toBeDefined();

    await bot.handleUpdate(press(1, "del:session_abc"));
    expect(crisp.states).toEqual([["session_abc", "resolved"]]);
    expect(telegram.calls.at(-1)).toEqual(["deleteForumTopic", topic]);
    expect(store.get("session_abc")).toBeUndefined();
  });

  it("sends Telegram formatting as Markdown and warns about edits (L5, L6)", async () => {
    const { bot, bridge, crisp, store, message, replies } = setup();
    await bridge.onVisitorMessage(visitor("hi"));
    const topic = store.get("session_abc")!.topicId;
    const update = message(1, "see docs", topic);
    (update.message as { entities?: unknown }).entities = [{ type: "text_link", offset: 4, length: 4, url: "https://d.example" }];
    await bot.handleUpdate(update);
    expect(crisp.sent.at(-1)?.[1]).toBe("see [docs](https://d.example)");

    const edited = message(1, "see the docs", topic);
    await bot.handleUpdate({ update_id: 500, edited_message: { ...edited.message!, edit_date: 1 } } as Update);
    expect(replies().at(-1)).toContain("修改不会同步给访客");
  });

  it("keys updates by topic so different conversations run in parallel (M3)", () => {
    const ctx = (thread?: number) =>
      ({ message: { chat: { id: GROUP }, message_thread_id: thread, is_topic_message: thread !== undefined } }) as never;
    expect(updateKey(ctx(7))).toBe(`${GROUP}:7`);
    expect(updateKey(ctx(8))).not.toBe(updateKey(ctx(7)));
    expect(updateKey(ctx())).toBe(`${GROUP}:main`);
  });
});
