/** Entry point: `node dist/index.js` (or `npm start`). */
import { createApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger, describeError, setLogLevel } from "./logger.js";

const log = createLogger("main");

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

  const app = createApp(cfg);
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`Received ${signal}, shutting down`);
    await app.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await app.start();
  } catch (err) {
    log.error(`Startup failed: ${describeError(err)}`);
    await app.stop().catch(() => undefined);
    return 1;
  }
  return -1; // keep running
}

process.on("unhandledRejection", (reason) => log.error(`Unhandled rejection: ${describeError(reason)}`, reason));

main().then((code) => {
  if (code >= 0) process.exit(code);
});
