/** Core bridge between Crisp conversations and Telegram forum topics. */
import type { ConversationMeta, EventsMessageReceived, EventsMessageSend, EventsSessionGeneric, EventsSessionSetState } from "crisp-api";
import { type Api, GrammyError, InlineKeyboard } from "grammy";
import type { AIResponderLike } from "./ai.js";
import type { AutoReplier } from "./autoreply.js";
import type { Config } from "./config.js";
import type { CrispGateway } from "./crisp.js";
import { TG_CAPTION_LIMIT, clip, esc, formatTimestamp, renderHeader, safeUrl, splitHtml, topicName, visitorLink } from "./formatting.js";
import { type Bytes, ImageUploadError, type ImageUploader } from "./images.js";
import { createLogger, describeError } from "./logger.js";
import { KeyedMutex } from "./mutex.js";
import { type Session, type SessionStore, newSession } from "./store.js";

const log = createLogger("bridge");

export const AI_CALLBACK_PREFIX = "ai:";
export const DRAFT_CALLBACK_PREFIX = "draft:";
/** "del:<session>" confirms /delete, "del:cancel" dismisses the question. */
export const DELETE_CALLBACK_PREFIX = "del:";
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
  | "deleteForumTopic"
  | "sendMessage"
  | "sendPhoto"
  | "sendDocument"
  | "sendAnimation"
  | "sendAudio"
  | "editMessageText"
  | "editMessageReplyMarkup"
  | "pinChatMessage"
  | "unpinChatMessage"
>;

type MediaKind = "photo" | "document" | "animation" | "audio";
type Incoming = { website_id: string; session_id: string };

/** A visitor message, from RTM (`message:send`) or replayed from the conversation history. */
export interface VisitorMessage {
  website_id: string;
  session_id: string;
  type?: string;
  from?: string;
  content?: unknown;
  fingerprint?: number;
  timestamp?: number;
  user?: { nickname?: string };
  /** Files sent together with a text (e.g. a screenshot under a question). */
  attachments?: unknown;
}

type InboxItem = { msg: VisitorMessage; replayed: boolean; resolve: () => void };

const isText = (msg: VisitorMessage) => (msg.type ?? "text") === "text" && typeof msg.content === "string";

type Attachment = { name?: string; type?: string; url: string };
/** The files attached to a text or note message (Crisp keeps them apart from the text). */
export function attachmentsOf(msg: { attachments?: unknown }): Attachment[] {
  if (!Array.isArray(msg.attachments)) return [];
  return msg.attachments.filter(
    (a): a is Attachment => Boolean(a) && typeof a === "object" && typeof (a as { url?: unknown }).url === "string",
  );
}

/** Meta key: time (ms) up to which every visitor message is known to have reached Telegram. */
const MARKER_KEY = "visitor_delivered_until_ms";
/** Re-check this much before the marker, to cover events that were in flight. */
const CATCH_UP_OVERLAP_MS = 10 * 60_000;
/** Never replay further back than this. */
const CATCH_UP_MAX_WINDOW_MS = 3 * 86_400_000;
const CATCH_UP_MAX_PAGES = 10;
/** Replayed messages older than this get no automatic answer. */
const REPLAY_ANSWER_MAX_AGE_MS = 10 * 60_000;

/** Lower-cased Telegram error description, or undefined for non-Telegram errors. */
const tgError = (err: unknown) => (err instanceof GrammyError ? err.description.toLowerCase() : undefined);
const THREAD_GONE = ["thread not found", "topic_deleted", "topic_id_invalid"];
const isThreadGone = (err: unknown) => {
  const error = tgError(err);
  return Boolean(error && THREAD_GONE.some((marker) => error.includes(marker)));
};

/** Telegram will never accept this content, so sending it again cannot help. */
const CONTENT_REJECTED = /can't parse|text is empty|must be non-empty|too long|encoded in utf-8/;
const isContentRejected = (err: unknown) => CONTENT_REJECTED.test(tgError(err) ?? "");

/**
 * The topic was deleted in Telegram and the message was not from the visitor, so it was not
 * recreated: the conversation is forgotten until the visitor writes again.
 */
export class TopicGoneError extends Error {
  override name = "TopicGoneError";
}

interface PostOptions {
  /** Recreate the topic when it was deleted; only for visitor messages, which need an answer. */
  recreate?: boolean;
  /** Deliver without a notification sound (e.g. replies mirrored from the Crisp dashboard). */
  silent?: boolean;
}

/** Outcome of /delete. */
export type DeleteResult = "deleted" | { closedInstead: string };

export interface BridgeDeps {
  cfg: Config;
  store: SessionStore;
  crisp: CrispGateway;
  telegram: TelegramApi;
  ai?: AIResponderLike;
  autoreply?: AutoReplier;
  uploader?: ImageUploader;
  /** Whether the Crisp RTM socket is connected; defaults to always connected. */
  isConnected?: () => boolean;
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
  private readonly isConnected: () => boolean;
  private readonly inbox = new Map<string, InboxItem[]>();
  private pendingVisitorItems = 0;
  private deliveryFailed = false;
  private catchUpRunning = false;
  private catchUpAgain = false;
  private readonly limitNotices = new Map<string, number>();
  private readonly draftsInFlight = new Set<number>();

  /** Sends to Crisp still waiting for their HTTP response, per conversation (see onOperatorMessage). */
  private readonly sending = new Map<string, Set<Promise<unknown>>>();
  /** Longest wait for our own pending sends before deciding an operator message is not ours. */
  echoWaitMs = 15_000;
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
    this.isConnected = deps.isConnected ?? (() => true);
  }

  // ================================================================ helpers

  private ours(data: Incoming): boolean {
    return data.website_id === this.websiteId && Boolean(data.session_id);
  }

  /**
   * Send to Crisp and remember the fingerprint, so the RTM echo of this message is not mirrored
   * back into the topic. The send is tracked while in flight because the echo can arrive first.
   */
  private async sendToCrisp(sessionId: string, send: () => Promise<number | undefined>): Promise<void> {
    const pending = send();
    let set = this.sending.get(sessionId);
    if (!set) this.sending.set(sessionId, (set = new Set()));
    set.add(pending);
    try {
      this.rememberFingerprint(await pending);
    } finally {
      set.delete(pending);
      if (set.size === 0 && this.sending.get(sessionId) === set) this.sending.delete(sessionId);
    }
  }

  /** Wait (bounded) until this bridge's in-flight sends to a conversation have finished. */
  private async ownSendsSettled(sessionId: string): Promise<void> {
    const pending = [...(this.sending.get(sessionId) ?? [])];
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((resolve) => (timer = setTimeout(resolve, this.echoWaitMs))),
    ]);
    clearTimeout(timer);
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
    meta ??= (await this.fetchMeta(session.sessionId)) ?? {};
    const text = renderHeader(meta, session.nickname, this.websiteId, session.sessionId, this.cfg.bot.headerFields);
    try {
      const msg = await this.sendToTopic(session, (thread) =>
        this.tg.sendMessage(this.groupId, text, {
          message_thread_id: thread,
          parse_mode: "HTML",
          reply_markup: this.aiKeyboard(session),
          link_preview_options: { is_disabled: true },
          disable_notification: true, // the visitor message that follows rings, the header need not
        }),
      );
      session.headerMessageId = msg.message_id;
      this.store.update(session.sessionId, { headerMessageId: msg.message_id });
      await this.tg
        .pinChatMessage(this.groupId, msg.message_id, { disable_notification: true })
        .catch((err: unknown) => log.debug(`Could not pin header: ${describeError(err)}`));
    } catch (err) {
      if (err instanceof TopicGoneError) return; // a profile update for a topic deleted in Telegram
      log.error(`Could not post the header for ${session.sessionId}: ${describeError(err)}`);
    }
  }

  private async fetchMeta(sessionId: string): Promise<ConversationMeta | undefined> {
    try {
      return await this.crisp.getMeta(sessionId);
    } catch (err) {
      log.warn(`Could not load visitor info for ${sessionId}: ${describeError(err)}`);
      return undefined;
    }
  }

  async refreshHeader(session: Session): Promise<void> {
    const meta = await this.fetchMeta(session.sessionId);
    if (!meta) return; // keep the header we have rather than replace it with an empty one
    await this.applyHeader(session, meta);
  }

  private async applyHeader(session: Session, meta: ConversationMeta): Promise<void> {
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
        renderHeader(meta, session.nickname, this.websiteId, session.sessionId, this.cfg.bot.headerFields),
        { parse_mode: "HTML", reply_markup: this.aiKeyboard(session), link_preview_options: { is_disabled: true } },
      );
    } catch (err) {
      const error = tgError(err) ?? "";
      if (error.includes("not modified")) return;
      if (error.includes("not found")) return this.postHeader(session, meta);
      log.warn(`Could not update header for ${session.sessionId}: ${describeError(err)}`);
    }
  }

  /**
   * Post a fresh header at the bottom of the topic and unpin the old one (`/info`).
   * Returns false, changing nothing, when Crisp did not provide the visitor's details.
   */
  async repostHeader(session: Session): Promise<boolean> {
    const meta = await this.fetchMeta(session.sessionId);
    if (!meta) return false;
    const old = session.headerMessageId;
    session.headerMessageId = null;
    await this.applyHeader(session, meta);
    if (old && old !== session.headerMessageId) {
      await this.tg
        .unpinChatMessage(this.groupId, old)
        .catch((err: unknown) => log.debug(`Could not unpin the old header: ${describeError(err)}`));
    }
    return true;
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

  /**
   * Send into the session topic, reopening a closed topic. A deleted topic is recreated only when
   * `recreate` is set (visitor messages); otherwise the conversation is forgotten and
   * TopicGoneError is thrown, so a Crisp-side event never brings back a topic someone deleted.
   */
  private async sendToTopic<T>(session: Session, send: (threadId: number) => Promise<T>, opts: PostOptions = {}): Promise<T> {
    try {
      return await send(session.topicId);
    } catch (err) {
      const error = tgError(err);
      if (error?.includes("topic_closed")) {
        await this.reopen(session);
        return send(session.topicId);
      }
      if (isThreadGone(err)) {
        if (!opts.recreate) {
          this.forget(session.sessionId);
          log.info(`Topic ${session.topicId} was deleted in Telegram; ${session.sessionId} gets a new topic when the visitor writes again`);
          throw new TopicGoneError(`topic ${session.topicId} was deleted`);
        }
        log.warn(`Topic ${session.topicId} is gone, recreating for ${session.sessionId}`);
        const fresh = await this.createTopic(session.sessionId, session.nickname, session);
        if (!fresh) throw err;
        Object.assign(session, { topicId: fresh.topicId, headerMessageId: fresh.headerMessageId, topicClosed: false });
        return send(session.topicId);
      }
      throw err;
    }
  }

  async postText(session: Session, html: string, opts: PostOptions = {}): Promise<void> {
    for (const chunk of splitHtml(html)) {
      await this.sendToTopic(
        session,
        (thread) =>
          this.tg.sendMessage(this.groupId, chunk, {
            message_thread_id: thread,
            parse_mode: "HTML",
            link_preview_options: { is_disabled: true },
            ...(opts.silent ? { disable_notification: true } : {}),
          }),
        opts,
      );
    }
  }

  private async postMedia(session: Session, kind: MediaKind, url: URL, name: string, prefix = "", opts: PostOptions = {}): Promise<void> {
    // Cut the visitor-chosen name before escaping so the caption never ends inside an HTML tag.
    const room = TG_CAPTION_LIMIT - prefix.length - url.host.length - 20;
    const caption = `${prefix}${esc([...name].slice(0, Math.max(room / 6, 0)).join(""))}（来自 ${esc(url.host)}）`;
    const other = { caption, parse_mode: "HTML" as const, ...(opts.silent ? { disable_notification: true } : {}) };
    const senders: Record<MediaKind, (thread: number) => Promise<unknown>> = {
      photo: (thread) => this.tg.sendPhoto(this.groupId, url.href, { ...other, message_thread_id: thread }),
      document: (thread) => this.tg.sendDocument(this.groupId, url.href, { ...other, message_thread_id: thread }),
      animation: (thread) => this.tg.sendAnimation(this.groupId, url.href, { ...other, message_thread_id: thread }),
      audio: (thread) => this.tg.sendAudio(this.groupId, url.href, { ...other, message_thread_id: thread }),
    };
    try {
      await this.sendToTopic(session, senders[kind], opts);
    } catch (err) {
      if (!(err instanceof GrammyError)) throw err;
      // Telegram could not fetch the URL (size, format, auth): fall back to a link.
      log.info(`Sending ${kind} by URL failed (${err.description}), posting a link instead`);
      await this.postText(session, `${prefix}📎 ${visitorLink(url.href, name)}`, opts);
    }
  }

  private async postContent(session: Session, kind: string, content: unknown, prefix = "", opts: PostOptions = {}): Promise<void> {
    if (kind === "text" || kind === "note") return this.postText(session, prefix + esc(content), opts);
    const file = content as { url?: string; name?: string; type?: string } | null;
    if ((kind === "file" || kind === "animation" || kind === "audio") && file?.url) {
      const url = safeUrl(file.url);
      // Only http(s) links are fetched or shown as links; anything else is shown as text.
      if (!url) return this.postText(session, `${prefix}📎 ${visitorLink(file.url, String(file.name ?? ""))}`, opts);
      const mime = String(file.type ?? "");
      const media: MediaKind =
        kind !== "file" ? kind : mime.startsWith("image/") && !mime.endsWith("gif") ? "photo" : "document";
      return this.postMedia(session, media, url, String(file.name ?? ""), prefix, opts);
    }
    const summary = typeof content === "string" ? content : (JSON.stringify(content) ?? "");
    return this.postText(session, `${prefix}<i>[${esc(kind)}]</i> ${esc(clip(summary, 500))}`, opts);
  }

  // ================================================================ Crisp -> Telegram

  /** RTM `message:send`: a visitor wrote something. */
  onVisitorMessage = (data: EventsMessageSend): Promise<void> => this.enqueueVisitor(data, false);

  /**
   * Queue a visitor message for its conversation. One drain loop per conversation forwards the
   * queue in order; messages that arrive while Telegram is rate limiting are merged into the next
   * send. The returned promise settles once this message has been handled.
   */
  private enqueueVisitor(msg: VisitorMessage, replayed: boolean): Promise<void> {
    if (!this.ours(msg) || (msg.from ?? "user") !== "user") return Promise.resolve();
    const sessionId = msg.session_id;
    return new Promise<void>((resolve) => {
      this.pendingVisitorItems++;
      const item: InboxItem = { msg, replayed, resolve };
      const queue = this.inbox.get(sessionId);
      if (queue) {
        queue.push(item); // a drain loop is already running for this conversation
        return;
      }
      this.inbox.set(sessionId, [item]);
      void this.drainInbox(sessionId);
    });
  }

  private async drainInbox(sessionId: string): Promise<void> {
    await this.mutex.run(sessionId, async () => {
      for (;;) {
        const batch = this.inbox.get(sessionId) ?? [];
        if (batch.length === 0) {
          this.inbox.delete(sessionId);
          return;
        }
        this.inbox.set(sessionId, []);
        try {
          await this.deliverVisitorBatch(sessionId, batch);
        } catch (err) {
          this.deliveryFailed = true;
          log.error(`Could not forward visitor messages of ${sessionId}: ${describeError(err)}`);
        } finally {
          this.pendingVisitorItems -= batch.length;
          for (const item of batch) item.resolve();
        }
      }
    });
    this.advanceMarker();
  }

  private async deliverVisitorBatch(sessionId: string, batch: InboxItem[]): Promise<void> {
    const seen = new Set<number>();
    const items = batch.filter(({ msg }) => {
      const fp = msg.fingerprint;
      if (fp === undefined) return true;
      if (seen.has(fp) || this.store.wasForwarded(sessionId, fp)) return false;
      seen.add(fp);
      return true;
    });
    if (items.length === 0) return;

    const session = await this.ensureSession(sessionId, items[0]!.msg.user?.nickname);
    if (!session) throw new Error("could not create a Telegram topic");
    this.store.touch(sessionId);

    // Consecutive texts go out as one Telegram message; anything else is posted on its own.
    let texts: InboxItem[] = [];
    const flushTexts = async () => {
      if (texts.length === 0) return;
      const run = texts;
      texts = [];
      const lines = run.map((i) => this.replayLabel(i) + esc(i.msg.content));
      try {
        await this.postText(session, lines.join("\n"), { recreate: true });
      } catch (err) {
        if (!isContentRejected(err)) throw err;
        // One of them is the problem: send them one by one so the others still arrive.
        for (const line of lines) await this.postAcceptable(session, () => this.postText(session, line, { recreate: true }));
      }
      await this.markDelivered(sessionId, run);
    };
    for (const item of items) {
      const files = attachmentsOf(item.msg);
      if (isText(item.msg) && files.length === 0) {
        texts.push(item);
        continue;
      }
      await flushTexts();
      const label = this.replayLabel(item);
      const post = (kind: string, content: unknown) =>
        this.postAcceptable(session, () => this.postContent(session, kind, content, label, { recreate: true }));
      if (!isText(item.msg) || String(item.msg.content).trim()) await post(item.msg.type ?? "text", item.msg.content);
      for (const file of files) await post("file", file);
      await this.markDelivered(sessionId, [item]);
    }
    await flushTexts();

    // Answer automatically only for fresh messages, not for old ones replayed after downtime.
    const now = Date.now();
    const answerable = items.filter(
      (i) => isText(i.msg) && (!i.replayed || now - (i.msg.timestamp ?? 0) < REPLAY_ANSWER_MAX_AGE_MS),
    );
    if (answerable.length) await this.autoAnswer(session, answerable.map((i) => String(i.msg.content)).join("\n"));
  }

  /**
   * Post visitor content. When Telegram refuses the content itself, point to Crisp instead:
   * retrying would fail every time and repeat whatever was posted before it.
   */
  private async postAcceptable(session: Session, post: () => Promise<void>): Promise<void> {
    try {
      await post();
    } catch (err) {
      if (!isContentRejected(err)) throw err;
      log.warn(`Telegram refused a visitor message of ${session.sessionId}: ${describeError(err)}`);
      await this.postText(session, "⚠️ 有一条访客消息无法在 Telegram 显示，请在 Crisp 中查看", { recreate: true });
    }
  }

  private replayLabel(item: InboxItem): string {
    return item.replayed ? `<i>[补发 ${esc(formatTimestamp(item.msg.timestamp))}]</i> ` : "";
  }

  /** Record delivery first, then tell Crisp the messages were read (so undelivered ones stay unread). */
  private async markDelivered(sessionId: string, items: InboxItem[]): Promise<void> {
    const fingerprints = items.map((i) => i.msg.fingerprint).filter((fp): fp is number => fp !== undefined);
    if (fingerprints.length === 0) return;
    this.store.markForwarded(sessionId, fingerprints);
    await this.crisp
      .markRead(sessionId, fingerprints)
      .catch((err: unknown) => log.debug(`markRead failed: ${describeError(err)}`));
  }

  /**
   * Move the "everything up to here reached Telegram" marker forward, but only while nothing is
   * queued, nothing failed, and the RTM socket is connected (so no event can have been missed).
   */
  private advanceMarker(): void {
    if (this.pendingVisitorItems === 0 && !this.deliveryFailed && !this.catchUpRunning && this.isConnected()) {
      this.store.setMeta(MARKER_KEY, String(Date.now()));
    }
  }

  /** Called periodically: records progress while the bridge is idle and connected. */
  checkpoint(): void {
    this.advanceMarker();
  }

  /** True when a delivery failed and a catch-up should retry it. */
  get needsCatchUp(): boolean {
    return this.deliveryFailed;
  }

  /**
   * Replay visitor messages that never reached Telegram: those sent while the RTM socket was down
   * (restart, network loss) or whose delivery failed. Run after every (re)connect, and regularly
   * with `minAgeMs`, which leaves out messages whose live event may still arrive.
   */
  async catchUp(minAgeMs = 0): Promise<number> {
    if (this.catchUpRunning) {
      this.catchUpAgain = true;
      return 0;
    }
    this.catchUpRunning = true;
    let replayed = 0;
    try {
      do {
        this.catchUpAgain = false;
        replayed += await this.catchUpOnce(minAgeMs);
        minAgeMs = 0; // asked for again by a reconnect
      } while (this.catchUpAgain);
    } catch (err) {
      this.deliveryFailed = true;
      log.warn(`Catch-up of missed visitor messages failed: ${describeError(err)}`);
    } finally {
      this.catchUpRunning = false;
    }
    this.advanceMarker();
    return replayed;
  }

  private async catchUpOnce(minAgeMs: number): Promise<number> {
    const marker = Number(this.store.getMeta(MARKER_KEY) ?? 0);
    if (!marker) {
      // First start: nothing was missed yet, start tracking from now.
      this.store.setMeta(MARKER_KEY, String(Date.now()));
      return 0;
    }
    const since = Math.max(marker - CATCH_UP_OVERLAP_MS, Date.now() - CATCH_UP_MAX_WINDOW_MS);

    // Conversations come newest-updated first; stop once a page reaches ones older than `since`.
    const sessionIds: string[] = [];
    for (let page = 1; page <= CATCH_UP_MAX_PAGES; page++) {
      const conversations = await this.crisp.listRecentConversations(page);
      const recent = conversations.filter((c) => (c.updated_at ?? 0) >= since);
      sessionIds.push(...recent.map((c) => c.session_id));
      // Only stop early when the list really is newest first; otherwise keep scanning (up to the cap).
      const first = conversations[0]?.updated_at ?? 0;
      const newestFirst = first >= (conversations.at(-1)?.updated_at ?? 0);
      if (conversations.length === 0 || (recent.length < conversations.length && newestFirst)) break;
      if (page === CATCH_UP_MAX_PAGES) log.warn(`Catch-up stopped after ${page} pages of conversations`);
    }

    this.deliveryFailed = false; // failures while replaying set it again
    const queued: Promise<void>[] = [];
    for (const sessionId of new Set(sessionIds)) {
      for (const msg of await this.missedMessages(sessionId, since, minAgeMs)) {
        queued.push(this.enqueueVisitor(msg, true));
      }
    }
    await Promise.all(queued);
    if (queued.length) log.info(`Replayed ${queued.length} visitor messages that had not reached Telegram`);
    return queued.length;
  }

  private async missedMessages(sessionId: string, since: number, minAgeMs: number): Promise<VisitorMessage[]> {
    const found = new Map<number, VisitorMessage>();
    // Page backwards from the newest message until the page reaches `since`.
    let before: number | undefined;
    for (let i = 0; i < 20; i++) {
      const messages = await this.crisp.getMessagesBefore(sessionId, before);
      if (messages.length === 0) break;
      let oldest = Infinity;
      for (const m of messages) {
        oldest = Math.min(oldest, m.timestamp ?? 0);
        if (m.from !== "user" || m.fingerprint === undefined || (m.timestamp ?? 0) < since) continue;
        if (minAgeMs && Date.now() - (m.timestamp ?? 0) < minAgeMs) continue;
        if (this.store.wasForwarded(sessionId, m.fingerprint)) continue;
        found.set(m.fingerprint, {
          website_id: this.websiteId,
          session_id: sessionId,
          type: m.type,
          from: m.from,
          content: m.content,
          fingerprint: m.fingerprint,
          timestamp: m.timestamp,
          user: m.user,
          attachments: m.attachments,
        });
      }
      if (oldest < since || (before !== undefined && oldest >= before)) break; // window covered, or no progress
      before = oldest;
    }
    return [...found.values()].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  }

  private async autoAnswer(session: Session, text: string): Promise<void> {
    const sid = session.sessionId;
    const keyword = this.autoreply?.match(sid, text);
    if (keyword !== undefined) {
      // Keep context so the model knows the conversation if AI is turned on later.
      this.ai?.remember(sid, "user", text);
      this.ai?.remember(sid, "assistant", keyword);
      return this.sendAutomatic(session, keyword, "💡 自动回复");
    }
    if (!this.ai) return;
    if (!session.aiEnabled) return this.ai.remember(sid, "user", text);

    const result = await this.ai.reply(sid, text);
    if ("limited" in result) return this.noticeLimit(session, result.limited);
    if (!("answer" in result)) return;
    if (!this.store.get(sid)?.aiEnabled) {
      // An operator replied or turned the AI off while it was thinking.
      this.ai.retract(sid, result.answer);
      return;
    }
    const lower = result.answer.toLowerCase();
    const blocked = this.cfg.openai.blockedWords.find((word) => lower.includes(word.toLowerCase()));
    if (blocked || this.cfg.openai.mode === "draft") {
      // Until an operator sends it, the visitor has not seen this answer: keep it out of the
      // AI's context, or later answers would refer to something the visitor never got.
      this.ai.retract(sid, result.answer);
      return this.postDraft(session, result.answer, blocked ? `含屏蔽词「${blocked}」，未自动发送` : undefined);
    }
    return this.sendAutomatic(session, result.answer, "🤖 AI 回复");
  }

  /** Send a keyword or AI answer to the visitor and show it in the topic. */
  private async sendAutomatic(session: Session, reply: string, label: string): Promise<void> {
    const sid = session.sessionId;
    try {
      await this.sendToCrisp(sid, () => this.crisp.sendText(sid, reply, this.cfg.crisp.botName, this.cfg.crisp.botAvatar));
    } catch (err) {
      log.error(`Could not deliver automatic reply to ${sid}: ${describeError(err)}`);
      return this.postText(session, `⚠️ ${label}发送失败：${esc(describeError(err))}`);
    }
    // Silent: the visitor's message just rang, this copy is only for context.
    await this.postText(session, `<b>${label}</b>\n${esc(reply)}`, { silent: true });
  }

  /** Tell operators (at most once an hour per conversation) that the AI is not answering. */
  private async noticeLimit(session: Session, reason: string): Promise<void> {
    const last = this.limitNotices.get(session.sessionId) ?? 0;
    if (Date.now() - last < 3_600_000) return;
    this.limitNotices.set(session.sessionId, Date.now());
    if (this.limitNotices.size > 2000) this.limitNotices.delete(this.limitNotices.keys().next().value!);
    await this.postText(session, `🤖 AI 未回复：${esc(reason)}，请人工处理`);
  }

  // ================================================================ AI drafts

  /** Post an AI answer for an operator to approve; nothing reaches the visitor yet. */
  private async postDraft(session: Session, text: string, note?: string): Promise<void> {
    const id = this.store.addDraft(session.sessionId, text);
    const shown = text.length > 3500 ? `${clip(text, 3500)}…` : text;
    const html = `<b>🤖 AI 草稿</b>${note ? `（${esc(note)}）` : ""}\n${esc(shown)}\n\n<i>访客还看不到，确认后才会发送</i>`;
    const keyboard = new InlineKeyboard()
      .text("✅ 发送给访客", `${DRAFT_CALLBACK_PREFIX}send:${id}`)
      .text("🗑 忽略", `${DRAFT_CALLBACK_PREFIX}drop:${id}`);
    await this.sendToTopic(session, (thread) =>
      this.tg.sendMessage(this.groupId, html, {
        message_thread_id: thread,
        parse_mode: "HTML",
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      }),
    );
  }

  /**
   * Send an approved draft to the visitor. Returns false when the draft no longer exists
   * (already sent or dropped by someone else); throws when Crisp refuses it (draft is kept).
   */
  async sendDraft(id: number): Promise<boolean> {
    if (this.draftsInFlight.has(id)) return false;
    const draft = this.store.getDraft(id);
    if (!draft) return false;
    this.draftsInFlight.add(id);
    try {
      await this.sendToCrisp(draft.sessionId, () =>
        this.crisp.sendText(draft.sessionId, draft.text, this.cfg.crisp.botName, this.cfg.crisp.botAvatar),
      );
      this.ai?.remember(draft.sessionId, "assistant", draft.text); // now part of the conversation
      this.store.takeDraft(id);
      this.store.touch(draft.sessionId);
      return true;
    } finally {
      this.draftsInFlight.delete(id);
    }
  }

  dropDraft(id: number): boolean {
    return !this.draftsInFlight.has(id) && this.store.takeDraft(id);
  }

  /** RTM `message:received`: an operator replied, possibly from the Crisp dashboard. */
  onOperatorMessage = async (data: EventsMessageReceived): Promise<void> => {
    if (!this.ours(data) || data.from !== "operator") return;
    // The echo of our own send can arrive before Crisp's HTTP response tells us its fingerprint,
    // so wait for this conversation's in-flight sends before deciding.
    if (this.ownFingerprints.has(data.fingerprint)) return; // sent by this bot
    await this.ownSendsSettled(data.session_id);
    if (this.ownFingerprints.has(data.fingerprint)) return;
    await this.mutex.run(data.session_id, async () => {
      const session = this.store.get(data.session_id);
      if (!session) return;
      const kind: string = data.type ?? "text";
      if (this.cfg.crisp.mirrorOperatorMessages && kind !== "event") {
        const who = esc(data.user?.nickname || "客服");
        const label = kind === "note" ? "📝 内部备注" : "🧑‍💼 Crisp 回复";
        try {
          // Silent: the operator wrote it, nobody needs to be alerted; it is there for context.
          const heading = `<b>${label} · ${who}</b>\n`;
          const files = attachmentsOf(data as { attachments?: unknown });
          if (!(files.length && kind === "text" && !String(data.content ?? "").trim())) {
            await this.postContent(session, kind, data.content, heading, { silent: true });
          }
          for (const file of files) await this.postContent(session, "file", file, heading, { silent: true });
        } catch (err) {
          if (err instanceof TopicGoneError) return;
          throw err;
        }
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
    await this.sendToCrisp(session.sessionId, () =>
      this.crisp.sendText(session.sessionId, text, this.operatorName(displayName), this.cfg.crisp.operatorAvatar),
    );
    await this.afterOperatorReply(session, text);
  }

  async operatorImage(session: Session, data: Bytes, filename: string, mime: string, displayName?: string): Promise<void> {
    if (!this.uploader) throw new ImageUploadError("未配置图床（easyimages），无法向访客发送图片");
    const url = await this.uploader.upload(data, filename, mime);
    const name = this.operatorName(displayName);
    const avatar = this.cfg.crisp.operatorAvatar;
    await this.sendToCrisp(session.sessionId, () =>
      this.cfg.easyimages.sendAs === "file"
        ? this.crisp.sendFile(session.sessionId, url, filename, mime, name, avatar)
        : this.crisp.sendText(session.sessionId, `![Image](${url})`, name, avatar),
    );
    await this.afterOperatorReply(session);
  }

  private async afterOperatorReply(session: Session, text?: string): Promise<void> {
    this.store.touch(session.sessionId);
    if (this.ai && text) this.ai.remember(session.sessionId, "assistant", text);
    if (session.aiEnabled && this.cfg.openai.pauseOnOperatorReply) {
      await this.setAi(session, false);
      // The visitor already has the reply: a failed notice must not be reported as a failed reply.
      await this.postText(session, "🤖 人工客服已介入，本会话 AI 自动回复已暂停（/ai 可重新开启）").catch((err: unknown) =>
        log.warn(`Could not post the AI pause notice for ${session.sessionId}: ${describeError(err)}`),
      );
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

  /**
   * `/delete`: resolve the conversation in Crisp (its history stays there), then delete the topic
   * and forget the conversation; a later visitor message opens a new topic. When the topic cannot
   * be deleted (the bot lacks the "delete messages" right), it is closed instead.
   */
  async deleteConversation(session: Session): Promise<DeleteResult> {
    return this.mutex.run(session.sessionId, async () => {
      // Inside the lock, so Crisp's own "resolved" event does not close the topic first.
      await this.crisp.setState(session.sessionId, "resolved"); // on failure nothing is deleted
      const current = this.store.get(session.sessionId);
      if (!current) return "deleted";
      try {
        await this.tg.deleteForumTopic(this.groupId, current.topicId);
      } catch (err) {
        if (!isThreadGone(err)) {
          log.warn(`Could not delete topic ${current.topicId}: ${describeError(err)}`);
          if (!current.topicClosed) await this.closeTopic(current, "✅ 会话已标记为已解决");
          return { closedInstead: describeError(err) };
        }
      }
      this.forget(current.sessionId);
      log.info(`Deleted topic ${current.topicId} of ${current.sessionId} (resolved in Crisp)`);
      return "deleted";
    });
  }

  /** Drop the conversation's topic mapping and AI context; the next visitor message starts over. */
  private forget(sessionId: string): void {
    this.store.delete(sessionId);
    this.ai?.forget(sessionId);
  }

  private async closeTopic(session: Session, notice: string): Promise<void> {
    try {
      await this.postText(session, notice, { silent: true }); // a status line, not a new message to answer
      await this.tg.closeForumTopic(this.groupId, session.topicId);
    } catch (err) {
      if (err instanceof TopicGoneError) return; // deleted in Telegram: already forgotten
      log.warn(`Could not close topic ${session.topicId}: ${describeError(err)}`);
    }
    session.topicClosed = true;
    this.store.update(session.sessionId, { topicClosed: true });
  }

  // ================================================================ maintenance

  /** Wait (at most `timeoutMs`) for queued visitor messages and in-flight replies to finish. */
  async idle(timeoutMs = 10_000): Promise<boolean> {
    const work = (async () => {
      for (;;) {
        await this.mutex.idle();
        await Promise.allSettled([...this.sending.values()].flatMap((set) => [...set]));
        if (this.inbox.size === 0 && this.sending.size === 0) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async expireIdleSessions(maxIdleDays: number): Promise<number> {
    const before = Date.now() / 1000 - maxIdleDays * 86400;
    let expired = 0;
    for (const { sessionId } of this.store.idleSince(before)) {
      await this.mutex.run(sessionId, async () => {
        // Closing many topics takes a while: the visitor may have written again since the query.
        const session = this.store.get(sessionId);
        if (!session || session.lastActivity >= before) return;
        if (!session.topicClosed) await this.tg.closeForumTopic(this.groupId, session.topicId).catch(() => undefined);
        this.forget(sessionId);
        expired++;
      });
    }
    if (expired) log.info(`Forgot ${expired} conversations idle for more than ${maxIdleDays} days`);
    return expired;
  }
}
