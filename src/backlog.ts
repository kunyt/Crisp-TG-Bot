/**
 * Watches how many Telegram API calls to the support group are waiting.
 *
 * Telegram allows a bot about 20 messages per minute in one group, and the throttler queues the
 * rest in memory. A long queue means visitors' messages show up late, so it is logged loudly.
 * Install it last (`bot.api.config.use`) so it is the outermost transformer and sees calls
 * before the throttler holds them back.
 */
import type { Transformer } from "grammy";
import { createLogger } from "./logger.js";

const log = createLogger("backlog");

export interface BacklogMonitor {
  transformer: Transformer;
  /** Calls to the group that have not finished yet. */
  readonly pending: number;
}

export function createBacklogMonitor(
  chatId: number,
  opts: { warnAt?: number; warnEveryMs?: number; now?: () => number } = {},
): BacklogMonitor {
  const warnAt = opts.warnAt ?? 20; // about one minute of sending at Telegram's group limit
  const warnEveryMs = opts.warnEveryMs ?? 60_000;
  const now = opts.now ?? Date.now;
  let pending = 0;
  let lastWarn = -Infinity;
  let warned = false;

  const transformer: Transformer = async (prev, method, payload, signal) => {
    const counted = (payload as { chat_id?: unknown } | undefined)?.chat_id === chatId;
    if (!counted) return prev(method, payload, signal);
    pending++;
    if (pending >= warnAt && now() - lastWarn >= warnEveryMs) {
      lastWarn = now();
      warned = true;
      log.warn(
        `${pending} Telegram messages are queued for the support group (Telegram allows about 20 per minute); ` +
          "new visitor messages will appear late",
      );
    }
    try {
      return await prev(method, payload, signal);
    } finally {
      pending--;
      if (warned && pending === 0) {
        warned = false;
        log.info("Telegram send queue for the support group has drained");
      }
    }
  };

  return {
    transformer,
    get pending() {
      return pending;
    },
  };
}
