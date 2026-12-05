/** Application assembly and lifecycle. */
import { existsSync } from "node:fs";
import path from "node:path";
import { autoRetry } from "@grammyjs/auto-retry";
import { type RunnerHandle, run, sequentialize } from "@grammyjs/runner";
import { apiThrottler } from "@grammyjs/transformer-throttler";
import { Bot, BotError, GrammyError } from "grammy";
import type { Update } from "grammy/types";
import { AccessControl } from "./access.js";
import { AIResponder } from "./ai.js";
import { AutoReplier } from "./autoreply.js";
import { createBacklogMonitor } from "./backlog.js";
import { Bridge, PROFILE_EVENTS } from "./bridge.js";
import { type Config, ConfigError, aiEnabled, databasePath, imagesEnabled } from "./config.js";
import { type CrispHandlers, CrispService } from "./crisp.js";
import { EasyImagesUploader } from "./images.js";
import { createLogger, describeError } from "./logger.js";
import { DatabaseLockedError, SchemaVersionError, SessionStore } from "./store.js";
import { CRISP_HOOK_PATH, TELEGRAM_HOOK_PATH, type WebhookServer, createWebhookServer, deriveSecret } from "./server.js";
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
/** Restart (exit 1) when the Crisp RTM socket stays down this long; socket.io gives up after a server-side disconnect. */
const RTM_DOWN_LIMIT_MS = 5 * 60_000;
/** Daily database backups kept in <dataDir>/backups. */
const BACKUPS_KEPT = 7;
/** Webhook mode: Telegram updates processed at once; beyond this Telegram is asked to retry later. */
const MAX_UPDATES_IN_FLIGHT = 200;
/** Webhook mode: how often to check that Telegram still has our webhook and can reach it. */
const WEBHOOK_CHECK_INTERVAL_MS = 10 * 60_000;
const ALLOWED_UPDATES = ["message", "edited_message", "callback_query"] as const;

export function createApp(cfg: Config, opts: AppOptions = {}): App {
  // getUpdates long-polls for 30s; anything slower than a minute is treated as failed
  // (grammY's default of 500s could hold a conversation's lock for minutes).
  const bot = new Bot(cfg.bot.token, { client: { timeoutSeconds: 60 } });
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }));
  bot.api.config.use(apiThrottler());
  // Installed last = outermost: counts calls before the throttler queues them.
  bot.api.config.use(createBacklogMonitor(cfg.bot.groupId).transformer);

  const webhook = cfg.server.mode === "webhook";
  const crisp = new CrispService(cfg.crisp.id, cfg.crisp.key, cfg.crisp.website, webhook ? "webhooks" : "websockets");
  let store: SessionStore | undefined;
  const timers: NodeJS.Timeout[] = [];
  let runner: RunnerHandle | undefined;
  let http: WebhookServer | undefined;
  const updatesInFlight = new Set<Promise<void>>();
  let activeBridge: Bridge | undefined;

  async function start(): Promise<void> {
    await crisp.verify();
    log.info(`Crisp credentials verified for website ${cfg.crisp.website}`);

    await bot.init();
    const chat = await bot.api.getChat(cfg.bot.groupId);
    if (!("is_forum" in chat && chat.is_forum)) {
      throw new ConfigError(`Telegram 群 ${cfg.bot.groupId} 未开启话题（Topics）功能`);
    }
    log.info(`Logged in to Telegram as @${bot.botInfo.username}`);

    try {
      store = new SessionStore(databasePath(cfg));
    } catch (err) {
      // Restarting cannot fix a database from a newer release: stop with the config exit code.
      if (err instanceof SchemaVersionError) throw new ConfigError(err.message);
      // A second copy: exit 1, so a supervised instance retries until the other one is gone.
      if (err instanceof DatabaseLockedError) throw new Error(err.message);
      throw err;
    }
    log.info(`Session store ready at ${databasePath(cfg)} (schema ${store.schemaVersion}, ${store.count()} conversations)`);
    const legacyPickle = path.join(cfg.app.dataDir, "bot_persistence.pickle");
    if (store.count() === 0 && (existsSync(legacyPickle) || existsSync("bot_persistence.pickle"))) {
      log.warn("Found bot_persistence.pickle from the old Python bot. It cannot be imported: existing visitors will get new topics on their next message.");
    }

    const ai = aiEnabled(cfg) ? new AIResponder(cfg.openai) : undefined;
    const uploader = imagesEnabled(cfg) ? new EasyImagesUploader(cfg.easyimages.apiUrl!, cfg.easyimages.apiToken!) : undefined;
    if (uploader && cfg.easyimages.apiUrl!.toLowerCase().startsWith("http://")) {
      log.warn("easyimages.apiUrl uses plain http: the API token and images travel unencrypted; prefer https");
    }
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
    activeBridge = bridge;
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
    await crisp.listen(
      handlers,
      () => void bridge.catchUp(),
      () => opts.onFatal?.(new ConfigError("Crisp rejected the plugin credentials (RTM authentication failed)")),
    );

    timers.push(
      setInterval(() => bridge.checkpoint(), CHECKPOINT_INTERVAL_MS),
      setInterval(() => {
        if (bridge.needsCatchUp && crisp.connected) void bridge.catchUp();
      }, RETRY_INTERVAL_MS),
      setInterval(() => {
        const down = crisp.disconnectedForMs;
        if (down > RTM_DOWN_LIMIT_MS) {
          opts.onFatal?.(new Error(`Crisp RTM has been disconnected for ${Math.round(down / 60_000)} minutes`));
        }
      }, 30_000),
    );
    const maintenance = () => {
      const cutoff = Date.now() / 1000 - FORWARDED_RETENTION_DAYS * 86400;
      const pruned = (store?.pruneForwarded(cutoff) ?? 0) + (store?.pruneDrafts(cutoff) ?? 0);
      if (pruned) log.debug(`Pruned ${pruned} old delivery records and AI drafts`);
      try {
        // Once a day is enough; the file name carries the date, so later runs that day overwrite it.
        const file = store?.backup(path.join(cfg.app.dataDir, "backups"), BACKUPS_KEPT);
        if (file) log.debug(`Database backed up to ${file}`);
      } catch (err) {
        log.warn(`Database backup failed: ${describeError(err)}`);
      }
      if (cfg.app.sessionExpireDays > 0) {
        void bridge.expireIdleSessions(cfg.app.sessionExpireDays).catch((err: unknown) => log.error("Expiry failed", err));
      }
    };
    timers.push(setInterval(maintenance, 6 * 3600 * 1000), setTimeout(maintenance, 120_000));

    await bot.api
      .setMyCommands(COMMANDS, { scope: { type: "chat", chat_id: cfg.bot.groupId } })
      .catch((err: unknown) => log.warn("Could not register bot commands", err));

    if (webhook) await startWebhook();
    else await startPolling();
  }

  async function startPolling(): Promise<void> {
    // Pending updates are kept (no drop) so replies sent while the bot restarted are not lost.
    await bot.api.deleteWebhook({ drop_pending_updates: false });
    runner = run(bot, { runner: { fetch: { allowed_updates: [...ALLOWED_UPDATES] }, silent: true } });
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

  async function startWebhook(): Promise<void> {
    const publicUrl = new URL(cfg.server.publicUrl);
    const basePath = publicUrl.pathname.replace(/\/+$/, "");
    const telegramSecret = cfg.server.telegramSecret || deriveSecret(cfg.bot.token, "telegram-webhook");
    const crispPathToken = cfg.server.crispPathToken || deriveSecret(cfg.crisp.key, "crisp-webhook");
    const telegramUrl = `${publicUrl.origin}${basePath}${TELEGRAM_HOOK_PATH}`;
    const crispUrl = `${publicUrl.origin}${basePath}${CRISP_HOOK_PATH}/${crispPathToken}`;

    http = createWebhookServer({
      basePath,
      telegramSecret,
      crispPathToken,
      crispSigningSecret: cfg.server.crispSigningSecret,
      onTelegramUpdate: (update) => {
        if (stopping || updatesInFlight.size >= MAX_UPDATES_IN_FLIGHT) return "busy";
        // Updates are handed over in arrival order; sequentialize keeps each topic in order.
        const task: Promise<void> = bot
          .handleUpdate(update as Update)
          .catch(async (err: unknown) => {
            if (err instanceof BotError) await bot.errorHandler(err);
            else log.error(`Telegram update failed: ${describeError(err)}`, err);
          })
          .catch((err: unknown) => log.error(`Telegram error handler failed: ${describeError(err)}`))
          .finally(() => updatesInFlight.delete(task));
        updatesInFlight.add(task);
        return "ok";
      },
      onCrispHook: (body) => (stopping ? "busy" : (crisp.receiveHook(body) ?? "ok")),
    });
    try {
      await http.listen(cfg.server.port, cfg.server.listen);
    } catch (err) {
      // A port in use or a bad address will not fix itself on a restart.
      throw new ConfigError(`Cannot listen on ${cfg.server.listen}:${cfg.server.port}: ${describeError(err)}`);
    }
    log.info(`Webhook server listening on http://${cfg.server.listen}:${cfg.server.port} for ${publicUrl.origin}${basePath || "/"}`);

    const register = () =>
      bot.api.setWebhook(telegramUrl, {
        secret_token: telegramSecret,
        allowed_updates: [...ALLOWED_UPDATES],
        // One request at a time keeps the updates of a topic in order; each is answered at once.
        max_connections: 1,
        drop_pending_updates: false,
      });
    let registered = false;
    try {
      await register();
      registered = true;
      log.info(`Telegram webhook set to ${telegramUrl}`);
    } catch (err) {
      // "bad webhook" (no certificate yet, DNS not pointing here...): keep running, so Crisp hooks
      // still work and the periodic check below retries, instead of restarting in a loop.
      if (!(err instanceof GrammyError) || err.error_code !== 400) throw err;
      log.error(`Telegram refused the webhook ${telegramUrl}: ${err.description}. Retrying every 10 minutes; check the domain and certificate.`);
    }
    log.info(`Crisp Web Hook URL (paste into the plugin's Web Hooks settings): ${crispUrl}`);
    if (!cfg.server.crispSigningSecret) {
      log.warn("server.crispSigningSecret is empty: Crisp hooks are only protected by the secret URL; set the plugin's signing secret to verify them");
    }

    let lastError = 0;
    const check = async () => {
      try {
        const info = await bot.api.getWebhookInfo();
        if (info.url !== telegramUrl) {
          // Another copy (or someone using the token) switched the bot to polling or another URL.
          if (registered) log.warn(`Telegram webhook was changed to ${info.url ? JSON.stringify(info.url) : "polling"}; setting it back`);
          await register();
          registered = true;
          log.info(`Telegram webhook set to ${telegramUrl}`);
        } else if (info.last_error_date && info.last_error_date !== lastError) {
          lastError = info.last_error_date;
          log.warn(`Telegram could not deliver to the webhook: ${info.last_error_message ?? "unknown error"} (check Nginx and the certificate)`);
        }
        if (info.pending_update_count > 100) log.warn(`${info.pending_update_count} Telegram updates are waiting for delivery`);
      } catch (err) {
        if (err instanceof GrammyError && err.error_code === 401) {
          opts.onFatal?.(new ConfigError("Telegram rejected the bot token (revoked?)"));
          return;
        }
        if (err instanceof GrammyError && err.error_code === 400) log.error(`Telegram refused the webhook ${telegramUrl}: ${err.description}`);
        else log.debug(`Webhook check failed: ${describeError(err)}`);
      }
    };
    timers.push(setTimeout(() => void check(), 60_000), setInterval(() => void check(), WEBHOOK_CHECK_INTERVAL_MS));
  }

  let stopping = false;
  async function stop(): Promise<void> {
    stopping = true;
    for (const timer of timers) clearTimeout(timer); // clears intervals too
    // Stop taking new work, let what is in flight finish, then close the database.
    if (runner?.isRunning()) await runner.stop();
    // The Telegram webhook stays registered: Telegram keeps the updates until the bot is back.
    await http?.close();
    crisp.close();
    if (updatesInFlight.size) {
      await Promise.race([Promise.allSettled([...updatesInFlight]), new Promise((r) => setTimeout(r, 10_000).unref())]);
    }
    if (activeBridge && !(await activeBridge.idle(10_000))) log.warn("Stopped while some messages were still being sent");
    store?.close();
  }

  return { start, stop };
}
