/** grammY handlers: operator replies, topic commands and the AI toggle button. */
import { type Bot, type Context, InlineKeyboard } from "grammy";
import type { Message } from "grammy/types";
import type { AccessControl } from "./access.js";
import { AI_CALLBACK_PREFIX, type Bridge, DELETE_CALLBACK_PREFIX, DRAFT_CALLBACK_PREFIX } from "./bridge.js";
import { clip, esc, HELP_TEXT } from "./formatting.js";
import type { Bytes } from "./images.js";
import { createLogger, describeError } from "./logger.js";
import { toCrispMarkdown } from "./markdown.js";
import type { Session } from "./store.js";

const log = createLogger("telegram");

/** Message kinds an operator might send; anything else is a service message and ignored. */
const CONTENT_KEYS = ["text", "photo", "document", "sticker", "voice", "video", "video_note", "audio", "animation", "location", "contact", "poll"] as const;

/** Notices about ignored messages are repeated at most this often per user or topic. */
const NOTICE_EVERY_MS = 3_600_000;

/**
 * Key for grammY runner's `sequentialize`: updates of one topic are handled in order, different
 * topics in parallel, so a slow image upload in one conversation does not hold up the others.
 */
export function updateKey(ctx: Context): string | undefined {
  const msg = ctx.message ?? ctx.callbackQuery?.message;
  if (!msg) return undefined;
  const thread = "message_thread_id" in msg && msg.is_topic_message ? msg.message_thread_id : "main";
  return `${msg.chat.id}:${thread}`;
}

export function registerHandlers(bot: Bot, bridge: Bridge, access: AccessControl): void {
  const { cfg } = bridge;
  const groupId = cfg.bot.groupId;

  const allowed = (msg: Message): Promise<boolean> =>
    access.allowed({ userId: msg.from?.id, isBot: msg.from?.is_bot, senderChatId: msg.sender_chat?.id });

  const lastNotice = new Map<string, number>();
  /** Reply with a notice unless the same notice went to the same key within the last hour. */
  const notice = async (ctx: Context, key: string, text: string) => {
    const now = Date.now();
    if (now - (lastNotice.get(key) ?? 0) < NOTICE_EVERY_MS) return;
    lastNotice.set(key, now);
    if (lastNotice.size > 1000) lastNotice.delete(lastNotice.keys().next().value!);
    await ctx.reply(text).catch((err: unknown) => log.debug(`Could not post notice: ${describeError(err)}`));
  };
  const denied = (ctx: Context) =>
    notice(ctx, `user:${ctx.from?.id}`, "⚠️ 只有群管理员（或配置的 admins）可以回复访客，此消息不会发给访客。");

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
    if (!msg) return undefined;
    if (!(await allowed(msg))) return void (await denied(ctx));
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
    // Fresh header at the bottom of the topic, old one unpinned.
    if (!(await bridge.repostHeader(session))) await ctx.reply("⚠️ 暂时无法从 Crisp 读取访客信息，请稍后再试。");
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

  // Deleting a topic cannot be undone, so /delete only asks; the button does the work.
  group.command("delete", async (ctx) => {
    const session = await commandSession(ctx);
    if (!session) return;
    const keyboard = new InlineKeyboard()
      .text("🗑 确认删除", DELETE_CALLBACK_PREFIX + session.sessionId)
      .text("取消", `${DELETE_CALLBACK_PREFIX}cancel`);
    await ctx.reply(
      [
        "确定删除这个会话话题吗？",
        "• Crisp 中的会话会标记为已解决，聊天记录仍保留在 Crisp；",
        "• 本话题及其中的所有消息会被删除，无法恢复；",
        "• 访客以后再发消息，会新建一个话题。",
      ].join("\n"),
      { reply_markup: keyboard },
    );
  });

  group.on("message", async (ctx) => {
    const msg = ctx.message;
    if (!CONTENT_KEYS.some((key) => key in msg)) return;
    if (msg.entities?.[0]?.type === "bot_command" && msg.entities[0].offset === 0) return; // unknown command
    if (!msg.is_topic_message) return; // the General topic is for team chat
    const session = topicSession(msg);
    if (!(await allowed(msg))) {
      if (session) await denied(ctx);
      return;
    }
    if (!session) {
      // Say so instead of silently dropping what the operator believes is a reply.
      await notice(
        ctx,
        `topic:${msg.message_thread_id}`,
        "⚠️ 此话题没有关联访客会话（会话可能已过期或已被清理），消息不会发给访客。",
      );
      return;
    }

    const name = displayName(msg);
    try {
      const imageDoc = msg.document?.mime_type?.startsWith("image/") ? msg.document : undefined;
      if (msg.text) {
        await bridge.operatorText(session, toCrispMarkdown(msg.text, msg.entities), name);
      } else if (msg.photo || imageDoc) {
        const source = msg.photo ? msg.photo[msg.photo.length - 1]! : imageDoc!;
        const filename = imageDoc?.file_name ?? `${source.file_unique_id}.jpg`;
        const mime = imageDoc?.mime_type ?? "image/jpeg";
        await bridge.operatorImage(session, await downloadFile(source.file_id), filename, mime, name);
        if (msg.caption) {
          try {
            await bridge.operatorText(session, toCrispMarkdown(msg.caption, msg.caption_entities), name);
          } catch (err) {
            log.warn(`Image caption to ${session.sessionId} failed: ${describeError(err)}`);
            await ctx.reply(`⚠️ 图片已发给访客，但说明文字发送失败：${describeError(err)}`);
            return;
          }
        }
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

  // Crisp messages cannot be edited from here: say so instead of letting the operator believe it.
  group.on("edited_message", async (ctx) => {
    const msg = ctx.editedMessage;
    if (!msg.is_topic_message || !topicSession(msg) || !(await allowed(msg))) return;
    await notice(ctx, `edit:${msg.message_id}`, "✏️ 修改不会同步给访客：访客看到的仍是原消息，如需更正请再发一条。");
  });

  bot.on("callback_query:data", async (ctx) => {
    if (!(await access.allowed({ userId: ctx.from.id, isBot: ctx.from.is_bot }))) {
      return void (await ctx.answerCallbackQuery({ text: "只有群管理员可以操作", show_alert: true }));
    }
    const data = ctx.callbackQuery.data;
    if (data.startsWith(DRAFT_CALLBACK_PREFIX)) return handleDraft(ctx, data.slice(DRAFT_CALLBACK_PREFIX.length));
    if (data.startsWith(DELETE_CALLBACK_PREFIX)) return handleDelete(ctx, data.slice(DELETE_CALLBACK_PREFIX.length));
    // "ai:<session>" (current) or "<session>,<bool>" (buttons created by the old Python bot)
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

  /** The buttons under the /delete question: "<session>" confirms, "cancel" dismisses. */
  async function handleDelete(ctx: Context, target: string): Promise<void> {
    if (target === "cancel") {
      await ctx.answerCallbackQuery({ text: "已取消" });
      await ctx.deleteMessage().catch(() => ctx.editMessageReplyMarkup().catch(() => undefined));
      return;
    }
    const session = bridge.store.get(target);
    const thread = ctx.callbackQuery?.message?.message_thread_id;
    if (!session || (thread !== undefined && thread !== session.topicId)) {
      await ctx.answerCallbackQuery({ text: "此会话已删除或已失效" });
      await ctx.editMessageReplyMarkup().catch(() => undefined);
      return;
    }
    await ctx.answerCallbackQuery({ text: "正在删除…" });
    let result;
    try {
      result = await bridge.deleteConversation(session);
    } catch (err) {
      log.warn(`Deleting conversation ${session.sessionId} failed: ${describeError(err)}`);
      await ctx
        .editMessageText(`⚠️ 删除失败，话题和 Crisp 会话都未改动：${describeError(err)}`)
        .catch(() => ctx.reply(`⚠️ 删除失败：${describeError(err)}`).catch(() => undefined));
      return;
    }
    if (result === "deleted") return; // the topic is gone, together with this question
    await ctx
      .editMessageText(
        `⚠️ Crisp 中已标记为已解决，但话题未能删除（${result.closedInstead}），已改为关闭。` +
          "请在群设置中给 Bot 授予「删除消息」权限后再试。",
      )
      .catch((err: unknown) => log.debug(`Could not update the /delete question: ${describeError(err)}`));
  }

  /** "send:<id>" / "drop:<id>" on an AI draft. */
  async function handleDraft(ctx: Context, action: string): Promise<void> {
    const [verb, rawId] = action.split(":");
    const id = Number(rawId);
    const name = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(" ") || "客服";
    let status: string;
    try {
      if (verb === "send") status = (await bridge.sendDraft(id)) ? `✅ 已由 ${name} 确认发送给访客` : "";
      else status = bridge.dropDraft(id) ? `🗑 已由 ${name} 忽略，访客未收到` : "";
    } catch (err) {
      log.warn(`Sending AI draft ${id} failed: ${describeError(err)}`);
      return void (await ctx.answerCallbackQuery({ text: clip(`发送失败：${describeError(err)}`, 190), show_alert: true }));
    }
    if (!status) {
      await ctx.answerCallbackQuery({ text: "此草稿已被处理或已过期" });
      await ctx.editMessageReplyMarkup().catch(() => undefined);
      return;
    }
    await ctx.answerCallbackQuery({ text: status });
    const msg = ctx.callbackQuery?.message;
    if (msg && "text" in msg && msg.text) {
      // Keep the original formatting: appending text leaves the entity offsets valid.
      await ctx
        .editMessageText(`${msg.text}\n\n${status}`, { entities: msg.entities })
        .catch((err: unknown) => log.debug(`Could not update draft message: ${describeError(err)}`));
    } else {
      await ctx.editMessageReplyMarkup().catch(() => undefined);
    }
  }

  bot.catch((err) => log.error(`Unhandled error while processing update ${err.ctx.update.update_id}: ${describeError(err.error)}`, err.error));
}
