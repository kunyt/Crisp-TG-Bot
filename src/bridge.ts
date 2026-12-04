/** Core bridge between Crisp conversations and Telegram forum topics. */
import type { ConversationMeta, EventsMessageReceived, EventsMessageSend, EventsSessionGeneric, EventsSessionSetState } from "crisp-api";
import { type Api, GrammyError, InlineKeyboard } from "grammy";
import type { AIResponderLike } from "./ai.js";
import type { AutoReplier } from "./autoreply.js";
import type { Config } from "./config.js";
import type { CrispGateway } from "./crisp.js";
import { TG_CAPTION_LIMIT, esc, renderHeader, splitHtml, topicName } from "./formatting.js";
import { type Bytes, ImageUploadError, type ImageUploader } from "./images.js";
import { createLogger, describeError } from "./logger.js";
import { KeyedMutex } from "./mutex.js";
import { type Session, type SessionStore, newSession } from "./store.js";

const log = createLogger("bridge");

export const AI_CALLBACK_PREFIX = "ai:";
/** Crisp RTM events that change visitor information shown in the topic header. */
export const PROFILE_EVENTS = [
  "session:set_email",
  "session:set_phone",
  "session:set_nickname",
  "session:set_subject",
  "session:set_data",
  "session:set_segments",
] as const;

/** The Telegram Bot API methods the bridge uses; grammY's `bot.api` satisfies it. */
export type TelegramApi = Pick<
  Api,
  | "createForumTopic"
  | "editForumTopic"
  | "closeForumTopic"
  | "reopenForumTopic"
  | "sendMessage"
  | "sendPhoto"
  | "sendDocument"
  | "sendAnimation"
  | "sendAudio"
  | "editMessageText"
  | "editMessageReplyMarkup"
  | "pinChatMessage"
>;

type MediaKind = "photo" | "document" | "animation" | "audio";
type Incoming = { website_id: string; session_id: string };

/** Lower-cased Telegram error description, or undefined for non-Telegram errors. */
const tgError = (err: unknown) => (err instanceof GrammyError ? err.description.toLowerCase() : undefined);
const THREAD_GONE = ["thread not found", "topic_deleted", "topic_id_invalid"];

export interface BridgeDeps {
  cfg: Config;
  store: SessionStore;
  crisp: CrispGateway;
  telegram: TelegramApi;
  ai?: AIResponderLike;
  autoreply?: AutoReplier;
  uploader?: ImageUploader;
}

export class Bridge {
  readonly cfg: Config;
  readonly store: SessionStore;
  readonly ai?: AIResponderLike;
  private readonly crisp: CrispGateway;
  private readonly tg: TelegramApi;
  private readonly autoreply?: AutoReplier;
  private readonly uploader?: ImageUploader;
  private readonly groupId: number;
  private readonly websiteId: string;
  private readonly mutex = new KeyedMutex();
  private readonly ownFingerprints = new Set<number>();
  private readonly pendingRefresh = new Set<string>();

  /** Wait before checking whether an operator echo is ours: RTM can beat the HTTP response. */
  echoGraceMs = 2000;
  refreshDelayMs = 3000;

  constructor(deps: BridgeDeps) {
    this.cfg = deps.cfg;
    this.store = deps.store;
    this.crisp = deps.crisp;
    this.tg = deps.telegram;
    this.ai = deps.ai;
    this.autoreply = deps.autoreply;
    this.uploader = deps.uploader;
    this.groupId = deps.cfg.bot.groupId;
    this.websiteId = deps.cfg.crisp.website;
  }

  // ================================================================ helpers

  private ours(data: Incoming): boolean {
    return data.website_id === this.websiteId && Boolean(data.session_id);
  }

  private rememberFingerprint(fingerprint: number | undefined): void {
    if (fingerprint === undefined) return;
    this.ownFingerprints.add(fingerprint);
    if (this.ownFingerprints.size > 2000) this.ownFingerprints.delete(this.ownFingerprints.values().next().value!);
  }

  aiKeyboard(session: Session): InlineKeyboard | undefined {
    if (!this.ai) return undefined;
    const label = session.aiEnabled ? "🤖 AI 回复：开启（点击关闭）" : "🤖 AI 回复：关闭（点击开启）";
    return new InlineKeyboard().text(label, AI_CALLBACK_PREFIX + session.sessionId);
  }

  // ================================================================ topic management

  private async ensureSession(sessionId: string, nickname?: string): Promise<Session | undefined> {
    const session = this.store.get(sessionId);
    if (!session) return this.createTopic(sessionId, nickname);
    if (session.topicClosed) await this.reopen(session);
    return session;
  }

  private async createTopic(sessionId: string, nickname?: string, previous?: Session): Promise<Session | undefined> {
    const name = topicName(nickname || previous?.nickname, sessionId);
    let topicId: number;
    try {
      topicId = (await this.tg.createForumTopic(this.groupId, name)).message_thread_id;
    } catch (err) {
      log.error(`Could not create a topic for ${sessionId}: ${describeError(err)}`);
      return undefined;
    }
    const session = newSession(sessionId, topicId, {
      nickname: name,
      aiEnabled: previous ? previous.aiEnabled : Boolean(this.ai) && this.cfg.openai.defaultEnabled,
      createdAt: previous?.createdAt ?? 0,
    });
    this.store.save(session);
    log.info(`Created topic ${topicId} for conversation ${sessionId}`);
    await this.postHeader(session);
    return session;
  }

  private async postHeader(session: Session, meta?: ConversationMeta): Promise<void> {
    meta ??= await this.fetchMeta(session.sessionId);
    const text = renderHeader(meta, session.nickname, this.websiteId, session.sessionId);
    try {
      const msg = await this.tg.sendMessage(this.groupId, text, {
        message_thread_id: session.topicId,
        parse_mode: "HTML",
        reply_markup: this.aiKeyboard(session),
        link_preview_options: { is_disabled: true },
      });
      session.headerMessageId = msg.message_id;
      this.store.update(session.sessionId, { headerMessageId: msg.message_id });
      await this.tg
        .pinChatMessage(this.groupId, msg.message_id, { disable_notification: true })
        .catch((err: unknown) => log.debug(`Could not pin header: ${describeError(err)}`));
    } catch (err) {
      log.error(`Could not post the header for ${session.sessionId}: ${describeError(err)}`);
    }
  }

  private async fetchMeta(sessionId: string): Promise<ConversationMeta> {
    try {
      return await this.crisp.getMeta(sessionId);
    } catch (err) {
      log.warn(`Could not load visitor info for ${sessionId}: ${describeError(err)}`);
      return {};
    }
  }

  async refreshHeader(session: Session): Promise<void> {
    const meta = await this.fetchMeta(session.sessionId);
    const nickname = meta.nickname?.trim();
    if (nickname && nickname !== session.nickname) {
      session.nickname = topicName(nickname, session.sessionId);
      this.store.update(session.sessionId, { nickname: session.nickname });
      await this.tg
        .editForumTopic(this.groupId, session.topicId, { name: session.nickname })
        .catch((err: unknown) => log.debug(`Could not rename topic: ${describeError(err)}`));
    }
    if (!session.headerMessageId) return this.postHeader(session, meta);
    try {
      await this.tg.editMessageText(
        this.groupId,
        session.headerMessageId,
        renderHeader(meta, session.nickname, this.websiteId, session.sessionId),
        { parse_mode: "HTML", reply_markup: this.aiKeyboard(session), link_preview_options: { is_disabled: true } },
      );
    } catch (err) {
      const error = tgError(err) ?? "";
      if (error.includes("not modified")) return;
      if (error.includes("not found")) return this.postHeader(session, meta);
      log.warn(`Could not update header for ${session.sessionId}: ${describeError(err)}`);
    }
  }

  private async reopen(session: Session): Promise<void> {
    try {
      await this.tg.reopenForumTopic(this.groupId, session.topicId);
    } catch (err) {
      if (!(tgError(err) ?? "").includes("not_modified")) {
        log.warn(`Could not reopen topic ${session.topicId}: ${describeError(err)}`);
      }
    }
    session.topicClosed = false;
    this.store.update(session.sessionId, { topicClosed: false });
  }

  /** Send into the session topic, repairing closed or deleted topics. */
  private async sendToTopic<T>(session: Session, send: (threadId: number) => Promise<T>): Promise<T> {
    try {
      return await send(session.topicId);
    } catch (err) {
      const error = tgError(err);
      if (error?.includes("topic_closed")) {
        await this.reopen(session);
        return send(session.topicId);
      }
      if (error && THREAD_GONE.some((marker) => error.includes(marker))) {
        log.warn(`Topic ${session.topicId} is gone, recreating for ${session.sessionId}`);
        const fresh = await this.createTopic(session.sessionId, session.nickname, session);
        if (!fresh) throw err;
        Object.assign(session, { topicId: fresh.topicId, headerMessageId: fresh.headerMessageId, topicClosed: false });
        return send(session.topicId);
      }
      throw err;
    }
  }

  async postText(session: Session, html: string): Promise<void> {
    for (const chunk of splitHtml(html)) {
      await this.sendToTopic(session, (thread) =>
        this.tg.sendMessage(this.groupId, chunk, {
          message_thread_id: thread,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        }),
      );
    }
  }

  private async postMedia(session: Session, kind: MediaKind, url: string, name: string, prefix = ""): Promise<void> {
    const caption = (prefix + esc(name)).slice(0, TG_CAPTION_LIMIT) || undefined;
    const other = { caption, parse_mode: "HTML" as const };
    const senders: Record<MediaKind, (thread: number) => Promise<unknown>> = {
      photo: (thread) => this.tg.sendPhoto(this.groupId, url, { ...other, message_thread_id: thread }),
      document: (thread) => this.tg.sendDocument(this.groupId, url, { ...other, message_thread_id: thread }),
      animation: (thread) => this.tg.sendAnimation(this.groupId, url, { ...other, message_thread_id: thread }),
      audio: (thread) => this.tg.sendAudio(this.groupId, url, { ...other, message_thread_id: thread }),
    };
    try {
      await this.sendToTopic(session, senders[kind]);
    } catch (err) {
      if (!(err instanceof GrammyError)) throw err;
      // Telegram could not fetch the URL (size, format, auth): fall back to a link.
      log.info(`Sending ${kind} by URL failed (${err.description}), posting a link instead`);
      await this.postText(session, `${prefix}📎 <a href="${esc(url)}">${esc(name || url)}</a>`);
    }
  }

  private async postContent(session: Session, kind: string, content: unknown, prefix = ""): Promise<void> {
    if (kind === "text" || kind === "note") return this.postText(session, prefix + esc(content));
    const file = content as { url?: string; name?: string; type?: string } | null;
    if ((kind === "file" || kind === "animation" || kind === "audio") && file?.url) {
      const mime = file.type ?? "";
      const media: MediaKind =
        kind !== "file" ? kind : mime.startsWith("image/") && !mime.endsWith("gif") ? "photo" : "document";
      return this.postMedia(session, media, file.url, file.name ?? "", prefix);
    }
    const summary = typeof content === "string" ? content : JSON.stringify(content);
    return this.postText(session, `${prefix}<i>[${esc(kind)}]</i> ${esc(summary.slice(0, 500))}`);
  }

  // ================================================================ Crisp -> Telegram

  /** RTM `message:send`: a visitor wrote something. */
  onVisitorMessage = (data: EventsMessageSend): Promise<void> => {
    if (!this.ours(data) || (data.from ?? "user") !== "user") return Promise.resolve();
    const sessionId = data.session_id;
    // Lock is taken synchronously so per-conversation order equals arrival order.
    return this.mutex.run(sessionId, async () => {
      const session = await this.ensureSession(sessionId, data.user?.nickname);
      if (!session) return;
      this.store.touch(sessionId);
      if (data.fingerprint !== undefined) {
        await this.crisp
          .markRead(sessionId, [data.fingerprint])
          .catch((err: unknown) => log.debug(`markRead failed: ${describeError(err)}`));
      }
      const kind = data.type ?? "text";
      await this.postContent(session, kind, data.content);
      if (kind === "text" && typeof data.content === "string") await this.autoAnswer(session, data.content);
    });
  };

  private async autoAnswer(session: Session, text: string): Promise<void> {
    const sid = session.sessionId;
    let reply = this.autoreply?.match(sid, text);
    let label = "💡 自动回复";
    if (reply === undefined && this.ai && session.aiEnabled) {
      reply = await this.ai.reply(sid, text);
      label = "🤖 AI 回复";
    } else if (this.ai) {
      // Keep context so the model knows the conversation if AI is turned on later.
      this.ai.remember(sid, "user", text);
      if (reply) this.ai.remember(sid, "assistant", reply);
    }
    if (!reply) return;
    try {
      this.rememberFingerprint(await this.crisp.sendText(sid, reply, this.cfg.crisp.botName, this.cfg.crisp.botAvatar));
    } catch (err) {
      log.error(`Could not deliver automatic reply to ${sid}: ${describeError(err)}`);
      return this.postText(session, `⚠️ ${label}发送失败：${esc(describeError(err))}`);
    }
    await this.postText(session, `<b>${label}</b>\n${esc(reply)}`);
  }

  /** RTM `message:received`: an operator replied, possibly from the Crisp dashboard. */
  onOperatorMessage = async (data: EventsMessageReceived): Promise<void> => {
    if (!this.ours(data) || data.from !== "operator") return;
    await new Promise((resolve) => setTimeout(resolve, this.echoGraceMs));
    if (this.ownFingerprints.has(data.fingerprint)) return; // sent by this bot
    await this.mutex.run(data.session_id, async () => {
      const session = this.store.get(data.session_id);
      if (!session) return;
      const kind: string = data.type ?? "text";
      if (this.cfg.crisp.mirrorOperatorMessages && kind !== "event") {
        const who = esc(data.user?.nickname || "客服");
        const label = kind === "note" ? "📝 内部备注" : "🧑‍💼 Crisp 回复";
        await this.postContent(session, kind, data.content, `<b>${label} · ${who}</b>\n`);
      }
      if (kind === "text" && typeof data.content === "string") await this.afterOperatorReply(session, data.content);
    });
  };

  /** RTM `session:set_state`: close the topic when the conversation is resolved. */
  onSessionState = async (data: EventsSessionSetState): Promise<void> => {
    if (!this.ours(data) || !this.cfg.crisp.closeTopicOnResolve || data.state !== "resolved") return;
    await this.mutex.run(data.session_id, async () => {
      const session = this.store.get(data.session_id);
      if (session && !session.topicClosed) await this.closeTopic(session, "✅ 会话已在 Crisp 中标记为已解决");
    });
  };

  /** Visitor profile changed: refresh the topic header (debounced). */
  onSessionUpdated = async (data: EventsSessionGeneric): Promise<void> => {
    if (!this.ours(data) || this.pendingRefresh.has(data.session_id)) return;
    this.pendingRefresh.add(data.session_id);
    try {
      await new Promise((resolve) => setTimeout(resolve, this.refreshDelayMs));
      await this.mutex.run(data.session_id, async () => {
        const session = this.store.get(data.session_id);
        if (session) await this.refreshHeader(session);
      });
    } finally {
      this.pendingRefresh.delete(data.session_id);
    }
  };

  // ================================================================ Telegram -> Crisp

  operatorName(displayName?: string): string {
    return this.cfg.crisp.operatorName.replaceAll("{name}", displayName || "客服");
  }

  async operatorText(session: Session, text: string, displayName?: string): Promise<void> {
    const fingerprint = await this.crisp.sendText(
      session.sessionId,
      text,
      this.operatorName(displayName),
      this.cfg.crisp.operatorAvatar,
    );
    this.rememberFingerprint(fingerprint);
    await this.afterOperatorReply(session, text);
  }

  async operatorImage(session: Session, data: Bytes, filename: string, mime: string, displayName?: string): Promise<void> {
    if (!this.uploader) throw new ImageUploadError("未配置图床（easyimages），无法向访客发送图片");
    const url = await this.uploader.upload(data, filename, mime);
    const name = this.operatorName(displayName);
    const avatar = this.cfg.crisp.operatorAvatar;
    const fingerprint =
      this.cfg.easyimages.sendAs === "file"
        ? await this.crisp.sendFile(session.sessionId, url, filename, mime, name, avatar)
        : await this.crisp.sendText(session.sessionId, `![Image](${url})`, name, avatar);
    this.rememberFingerprint(fingerprint);
    await this.afterOperatorReply(session);
  }

  private async afterOperatorReply(session: Session, text?: string): Promise<void> {
    this.store.touch(session.sessionId);
    if (this.ai && text) this.ai.remember(session.sessionId, "assistant", text);
    if (session.aiEnabled && this.cfg.openai.pauseOnOperatorReply) {
      await this.setAi(session, false);
      await this.postText(session, "🤖 人工客服已介入，本会话 AI 自动回复已暂停（/ai 可重新开启）");
    }
  }

  async setAi(session: Session, enabled: boolean): Promise<void> {
    session.aiEnabled = enabled;
    this.store.update(session.sessionId, { aiEnabled: enabled });
    if (!session.headerMessageId) return;
    await this.tg
      .editMessageReplyMarkup(this.groupId, session.headerMessageId, { reply_markup: this.aiKeyboard(session) })
      .catch((err: unknown) => log.debug(`Could not update AI button: ${describeError(err)}`));
  }

  async resolve(session: Session): Promise<void> {
    await this.crisp.setState(session.sessionId, "resolved");
    await this.mutex.run(session.sessionId, async () => {
      const current = this.store.get(session.sessionId);
      if (current && !current.topicClosed) await this.closeTopic(current, "✅ 会话已标记为已解决");
    });
  }

  private async closeTopic(session: Session, notice: string): Promise<void> {
    try {
      await this.postText(session, notice);
      await this.tg.closeForumTopic(this.groupId, session.topicId);
    } catch (err) {
      log.warn(`Could not close topic ${session.topicId}: ${describeError(err)}`);
    }
    session.topicClosed = true;
    this.store.update(session.sessionId, { topicClosed: true });
  }

  // ================================================================ maintenance

  async expireIdleSessions(maxIdleDays: number): Promise<number> {
    const expired = this.store.idleSince(Date.now() / 1000 - maxIdleDays * 86400);
    for (const session of expired) {
      if (!session.topicClosed) await this.tg.closeForumTopic(this.groupId, session.topicId).catch(() => undefined);
      this.store.delete(session.sessionId);
      this.ai?.forget(session.sessionId);
    }
    if (expired.length) log.info(`Forgot ${expired.length} conversations idle for more than ${maxIdleDays} days`);
    return expired.length;
  }
}
