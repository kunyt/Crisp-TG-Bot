/** Application assembly and lifecycle. */
import { existsSync } from "node:fs";
import path from "node:path";
import { autoRetry } from "@grammyjs/auto-retry";
import { apiThrottler } from "@grammyjs/transformer-throttler";
import { Bot } from "grammy";
import { AIResponder } from "./ai.js";
import { AutoReplier } from "./autoreply.js";
import { Bridge, PROFILE_EVENTS } from "./bridge.js";
import { type Config, ConfigError, aiEnabled, databasePath, imagesEnabled } from "./config.js";
import { type CrispHandlers, CrispService } from "./crisp.js";
import { EasyImagesUploader } from "./images.js";
import { createLogger } from "./logger.js";
import { SessionStore } from "./store.js";
import { registerHandlers } from "./telegram.js";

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

export function createApp(cfg: Config): App {
  const bot = new Bot(cfg.bot.token);
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }));
  bot.api.config.use(apiThrottler());

  const crisp = new CrispService(cfg.crisp.id, cfg.crisp.key, cfg.crisp.website);
  let store: SessionStore | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;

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

    const bridge = new Bridge({ cfg, store, crisp, telegram: bot.api, ai, autoreply, uploader });
    registerHandlers(bot, bridge);

    const handlers: CrispHandlers = {
      "message:send": bridge.onVisitorMessage,
      "message:received": bridge.onOperatorMessage,
      "session:set_state": bridge.onSessionState,
    };
    for (const event of PROFILE_EVENTS) handlers[event] = bridge.onSessionUpdated;
    await crisp.listen(handlers);

    if (cfg.app.sessionExpireDays > 0) {
      const expire = () => void bridge.expireIdleSessions(cfg.app.sessionExpireDays).catch((err: unknown) => log.error("Expiry failed", err));
      expiryTimer = setInterval(expire, 6 * 3600 * 1000);
      setTimeout(expire, 120_000).unref();
    }

    await bot.api
      .setMyCommands(COMMANDS, { scope: { type: "chat", chat_id: cfg.bot.groupId } })
      .catch((err: unknown) => log.warn("Could not register bot commands", err));

    // Pending updates are kept so replies sent while the bot restarted are not lost.
    // Updates are processed one after another, so operator replies keep their order.
    void bot.start({
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
      onStart: () => log.info("Telegram polling started"),
    });
  }

  async function stop(): Promise<void> {
    if (expiryTimer) clearInterval(expiryTimer);
    if (bot.isRunning()) await bot.stop();
    crisp.close();
    store?.close();
  }

  return { start, stop };
}
