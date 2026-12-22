/** Entry point: `node dist/index.js` (or `npm start`). */
import { createApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger, describeError, setLogLevel, setLogSecrets } from "./logger.js";
import { applyNetworkPreferences } from "./network.js";

const log = createLogger("main");

/** A shutdown that has not finished by then is cut short, so a supervisor can always restart us. */
const SHUTDOWN_LIMIT_MS = 20_000;

async function main(): Promise<number> {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      log.error(err.message);
      return 2;
    }
    throw err;
  }
  setLogLevel(cfg.app.logLevel);
  setLogSecrets([cfg.bot.token, cfg.crisp.key, cfg.openai.apiKey, cfg.easyimages.apiToken]);
  // Servers often run in UTC; operators read replay times and the AI daily limit in local time.
  if (cfg.app.timezone) process.env.TZ = cfg.app.timezone;
  applyNetworkPreferences(cfg.bot);
  if (cfg.bot.forceIPv4) log.info("forceIPv4 is on: connecting over IPv4 only");

  let stopping = false;
  const shutdown = async (reason: string, code: number) => {
    if (stopping) return;
    stopping = true;
    log.info(`${reason}, shutting down`);
    setTimeout(() => {
      log.error(`Shutdown did not finish within ${SHUTDOWN_LIMIT_MS / 1000}s, exiting anyway`);
      process.exit(code || 1);
    }, SHUTDOWN_LIMIT_MS).unref();
    await app.stop().catch((err: unknown) => log.warn(`Error while stopping: ${describeError(err)}`));
    process.exit(code);
  };
  // A fatal runtime error exits with 1 so systemd (Restart=on-failure) starts a fresh process.
  // A configuration problem found while running exits with 2 so systemd does not restart in a loop.
  const app = createApp(cfg, {
    onFatal: (err) => void shutdown("Fatal error", err instanceof ConfigError ? 2 : 1),
  });
  process.once("SIGINT", () => void shutdown("Received SIGINT", 0));
  process.once("SIGTERM", () => void shutdown("Received SIGTERM", 0));

  try {
    await app.start();
  } catch (err) {
    log.error(`Startup failed: ${describeError(err)}`);
    await app.stop().catch(() => undefined);
    return err instanceof ConfigError ? 2 : 1;
  }
  return -1; // keep running
}

process.on("unhandledRejection", (reason) => log.error(`Unhandled rejection: ${describeError(reason)}`, reason));
process.on("uncaughtException", (err) => {
  log.error(`Uncaught exception: ${describeError(err)}`, err);
  process.exit(1);
});

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (err: unknown) => {
    // Without this the process would end with code 0 and never be restarted.
    log.error(`Startup failed: ${describeError(err)}`, err);
    process.exit(1);
  },
);
