/** grammY handlers: operator replies, topic commands and the AI toggle button. */
import type { Bot, Context } from "grammy";
import type { Message } from "grammy/types";
import { AI_CALLBACK_PREFIX, type Bridge } from "./bridge.js";
import { esc, HELP_TEXT } from "./formatting.js";
import type { Bytes } from "./images.js";
import { createLogger, describeError } from "./logger.js";
import type { Session } from "./store.js";

const log = createLogger("telegram");

/** Message kinds an operator might send; anything else is a service message and ignored. */
const CONTENT_KEYS = ["text", "photo", "document", "sticker", "voice", "video", "video_note", "audio", "animation", "location", "contact", "poll"] as const;

export function registerHandlers(bot: Bot, bridge: Bridge): void {
  const { cfg } = bridge;
  const groupId = cfg.bot.groupId;

  const allowed = (msg: Message): boolean => {
    const user = msg.from;
    if (!user) return false;
    // Anonymous group admins post as the group itself.
    const anonymousAdmin = msg.sender_chat?.id === groupId;
    if (user.is_bot && !anonymousAdmin) return false;
    return cfg.bot.admins.length === 0 || cfg.bot.admins.includes(user.id);
  };

  const displayName = (msg: Message): string | undefined =>
    msg.sender_chat ? msg.author_signature : [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || undefined;

  const topicSession = (msg: Message): Session | undefined =>
    msg.is_topic_message && msg.message_thread_id ? bridge.store.getByTopic(msg.message_thread_id) : undefined;

  const downloadFile = async (fileId: string): Promise<Bytes> => {
    const file = await bot.api.getFile(fileId);
    const resp = await fetch(`https://api.telegram.org/file/bot${bot.token}/${file.file_path}`, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) throw new Error(`Telegram file download failed: HTTP ${resp.status}`);
    return new Uint8Array(await resp.arrayBuffer());
  };

  bot.command(["start", "help"], (ctx) => ctx.reply(HELP_TEXT));

  const group = bot.filter((ctx) => ctx.chat?.id === groupId);

  /** Resolve the conversation for a command typed inside a topic. */
  const commandSession = async (ctx: Context): Promise<Session | undefined> => {
    const msg = ctx.message;
    if (!msg || !allowed(msg)) return undefined;
    const session = topicSession(msg);
    if (!session) await ctx.reply("请在访客会话话题内使用此命令。");
    return session;
  };

  group.command("ai", async (ctx) => {
    const session = await commandSession(ctx);
    if (!session) return;
    if (!bridge.ai) return void (await ctx.reply("未配置 OpenAI，AI 回复不可用。"));
    await bridge.setAi(session, !session.aiEnabled);
    await ctx.reply(`🤖 本会话 AI 自动回复已${session.aiEnabled ? "开启" : "关闭"}`);
  });

  group.command("info", async (ctx) => {
    const session = await commandSession(ctx);
    if (!session) return;
    session.headerMessageId = null; // post a fresh header at the bottom of the topic
    await bridge.refreshHeader(session);
  });

  group.command("close", async (ctx) => {
    const session = await commandSession(ctx);
    if (!session) return;
    try {
      await bridge.resolve(session);
    } catch (err) {
      await ctx.reply(`⚠️ 结束会话失败：${esc(describeError(err))}`, { parse_mode: "HTML" });
    }
  });

  group.on("message", async (ctx) => {
    const msg = ctx.message;
    if (!allowed(msg) || !CONTENT_KEYS.some((key) => key in msg)) return;
    if (msg.entities?.[0]?.type === "bot_command" && msg.entities[0].offset === 0) return; // unknown command
    const session = topicSession(msg);
    if (!session) return;

    const name = displayName(msg);
    try {
      const imageDoc = msg.document?.mime_type?.startsWith("image/") ? msg.document : undefined;
      if (msg.text) {
        await bridge.operatorText(session, msg.text, name);
      } else if (msg.photo || imageDoc) {
        const source = msg.photo ? msg.photo[msg.photo.length - 1]! : imageDoc!;
        const filename = imageDoc?.file_name ?? `${source.file_unique_id}.jpg`;
        const mime = imageDoc?.mime_type ?? "image/jpeg";
        await bridge.operatorImage(session, await downloadFile(source.file_id), filename, mime, name);
        if (msg.caption) await bridge.operatorText(session, msg.caption, name);
      } else {
        await ctx.reply("⚠️ 暂不支持转发此类消息，请发送文字或图片。");
        return;
      }
    } catch (err) {
      log.warn(`Operator reply to ${session.sessionId} failed: ${describeError(err)}`);
      await ctx.reply(`⚠️ 发送失败，访客未收到此消息：${esc(describeError(err))}`, { parse_mode: "HTML" });
      return;
    }
    await ctx.react("👌").catch((err: unknown) => log.debug(`Could not react: ${describeError(err)}`));
  });

  // "ai:<session>" (current) or "<session>,<bool>" (buttons created by the old Python bot)
  bot.on("callback_query:data", async (ctx) => {
    if (cfg.bot.admins.length && !cfg.bot.admins.includes(ctx.from.id)) {
      return void (await ctx.answerCallbackQuery({ text: "你没有权限操作", show_alert: true }));
    }
    const data = ctx.callbackQuery.data;
    const sessionId = data.startsWith(AI_CALLBACK_PREFIX) ? data.slice(AI_CALLBACK_PREFIX.length) : data.split(",")[0]!;
    const session = bridge.store.get(sessionId);
    if (!bridge.ai || !session) {
      return void (await ctx.answerCallbackQuery({ text: "此功能不可用", show_alert: true }));
    }
    const messageId = ctx.callbackQuery.message?.message_id;
    if (messageId && session.headerMessageId !== messageId) {
      session.headerMessageId = messageId;
      bridge.store.update(sessionId, { headerMessageId: messageId });
    }
    await bridge.setAi(session, !session.aiEnabled);
    await ctx.answerCallbackQuery({ text: `AI 自动回复已${session.aiEnabled ? "开启" : "关闭"}` });
  });

  bot.catch((err) => log.error(`Unhandled error while processing update ${err.ctx.update.update_id}: ${describeError(err.error)}`, err.error));
}
