/** Application assembly and lifecycle. */
import { existsSync } from "node:fs";
import path from "node:path";
import { autoRetry } from "@grammyjs/auto-retry";
import { type RunnerHandle, run, sequentialize } from "@grammyjs/runner";
import { apiThrottler } from "@grammyjs/transformer-throttler";
import { Bot } from "grammy";
import { AccessControl } from "./access.js";
import { AIResponder } from "./ai.js";
import { AutoReplier } from "./autoreply.js";
import { createBacklogMonitor } from "./backlog.js";
import { Bridge, PROFILE_EVENTS } from "./bridge.js";
import { type Config, ConfigError, aiEnabled, databasePath, imagesEnabled } from "./config.js";
import { type CrispHandlers, CrispService } from "./crisp.js";
import { EasyImagesUploader } from "./images.js";
import { createLogger, describeError } from "./logger.js";
import { SessionStore } from "./store.js";
import { registerHandlers, updateKey } from "./telegram.js";

const log = createLogger("app");

const COMMANDS = [
  { command: "ai", description: "开关本会话 AI 自动回复" },
  { command: "info", description: "刷新访客信息" },
  { command: "close", description: "结束会话并关闭话题" },
  { command: "help", description: "使用说明" },
];

export interface App {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface AppOptions {
  /** Called when the app can no longer work (e.g. Telegram polling stopped); the process should exit. */
  onFatal?: (err: unknown) => void;
}

/** How often to retry visitor messages that could not be forwarded. */
const RETRY_INTERVAL_MS = 5 * 60_000;
/** How often to record that every visitor message so far has been delivered. */
const CHECKPOINT_INTERVAL_MS = 60_000;
/** Delivery records are kept this long to dedupe replays. */
const FORWARDED_RETENTION_DAYS = 7;

export function createApp(cfg: Config, opts: AppOptions = {}): App {
  const bot = new Bot(cfg.bot.token);
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }));
  bot.api.config.use(apiThrottler());
  // Installed last = outermost: counts calls before the throttler queues them.
  bot.api.config.use(createBacklogMonitor(cfg.bot.groupId).transformer);

  const crisp = new CrispService(cfg.crisp.id, cfg.crisp.key, cfg.crisp.website);
  let store: SessionStore | undefined;
  const timers: NodeJS.Timeout[] = [];
  let runner: RunnerHandle | undefined;

  async function start(): Promise<void> {
    await crisp.verify();
    log.info(`Crisp credentials verified for website ${cfg.crisp.website}`);

    await bot.init();
    const chat = await bot.api.getChat(cfg.bot.groupId);
    if (!("is_forum" in chat && chat.is_forum)) {
      throw new ConfigError(`Telegram 群 ${cfg.bot.groupId} 未开启话题（Topics）功能`);
    }
    log.info(`Logged in to Telegram as @${bot.botInfo.username}`);

    store = new SessionStore(databasePath(cfg));
    log.info(`Session store ready at ${databasePath(cfg)} (${store.count()} conversations)`);
    const legacyPickle = path.join(cfg.app.dataDir, "bot_persistence.pickle");
    if (store.count() === 0 && (existsSync(legacyPickle) || existsSync("bot_persistence.pickle"))) {
      log.warn("Found bot_persistence.pickle from the old Python bot. It cannot be imported: existing visitors will get new topics on their next message.");
    }

    const ai = aiEnabled(cfg) ? new AIResponder(cfg.openai) : undefined;
    const uploader = imagesEnabled(cfg) ? new EasyImagesUploader(cfg.easyimages.apiUrl!, cfg.easyimages.apiToken!) : undefined;
    const autoreply = new AutoReplier(cfg.autoreply.rules, cfg.autoreply.cooldownSeconds);
    log.info(
      `Features: AI=${Boolean(ai)} (model ${cfg.openai.model}, default ${cfg.openai.defaultEnabled ? "on" : "off"}), ` +
        `image upload=${Boolean(uploader)}, keyword rules=${autoreply.size}`,
    );

    const bridge = new Bridge({
      cfg,
      store,
      crisp,
      telegram: bot.api,
      ai,
      autoreply,
      uploader,
      isConnected: () => crisp.connected,
    });
    const access = new AccessControl(bot.api, cfg.bot.groupId, cfg.bot);
    log.info(`Operators: ${access.describe()}; AI answers: ${cfg.openai.mode === "draft" ? "drafts for approval" : "sent automatically"}`);
    // Updates of one topic run in order, different topics in parallel.
    bot.use(sequentialize(updateKey));
    registerHandlers(bot, bridge, access);

    const handlers: CrispHandlers = {
      "message:send": bridge.onVisitorMessage,
      "message:received": bridge.onOperatorMessage,
      "session:set_state": bridge.onSessionState,
    };
    for (const event of PROFILE_EVENTS) handlers[event] = bridge.onSessionUpdated;
    // After every (re)connect, forward visitor messages sent while the socket was down.
    await crisp.listen(handlers, () => void bridge.catchUp());

    timers.push(
      setInterval(() => bridge.checkpoint(), CHECKPOINT_INTERVAL_MS),
      setInterval(() => {
        if (bridge.needsCatchUp && crisp.connected) void bridge.catchUp();
      }, RETRY_INTERVAL_MS),
    );
    const maintenance = () => {
      const cutoff = Date.now() / 1000 - FORWARDED_RETENTION_DAYS * 86400;
      const pruned = (store?.pruneForwarded(cutoff) ?? 0) + (store?.pruneDrafts(cutoff) ?? 0);
      if (pruned) log.debug(`Pruned ${pruned} old delivery records and AI drafts`);
      if (cfg.app.sessionExpireDays > 0) {
        void bridge.expireIdleSessions(cfg.app.sessionExpireDays).catch((err: unknown) => log.error("Expiry failed", err));
      }
    };
    timers.push(setInterval(maintenance, 6 * 3600 * 1000));
    setTimeout(maintenance, 120_000).unref();

    await bot.api
      .setMyCommands(COMMANDS, { scope: { type: "chat", chat_id: cfg.bot.groupId } })
      .catch((err: unknown) => log.warn("Could not register bot commands", err));

    // Pending updates are kept (no drop) so replies sent while the bot restarted are not lost.
    await bot.api.deleteWebhook({ drop_pending_updates: false });
    runner = run(bot, { runner: { fetch: { allowed_updates: ["message", "callback_query"] }, silent: true } });
    log.info("Telegram polling started");
    // The runner task only settles when polling ends: by stop(), or on a fatal error such as a
    // revoked token (401) or a second instance polling the same bot (409). Without polling the
    // bridge is half dead, so report it and let the service manager restart the process.
    runner.task()?.then(
      () => {
        if (!stopping) opts.onFatal?.(new Error("Telegram polling stopped unexpectedly"));
      },
      (err: unknown) => {
        log.error(`Telegram polling stopped: ${describeError(err)}`);
        opts.onFatal?.(err);
      },
    );
  }

  let stopping = false;
  async function stop(): Promise<void> {
    stopping = true;
    for (const timer of timers) clearInterval(timer);
    if (runner?.isRunning()) await runner.stop();
    crisp.close();
    store?.close();
  }

  return { start, stop };
}
