/**
 * Retries Telegram calls that failed on the network (no answer, broken answer, timeout).
 *
 * @grammyjs/auto-retry doubles its delay up to one hour and logs nothing, so after a long outage
 * the bot could stay silent for up to another hour. Here the delay is capped, and the outage and
 * the recovery are logged. Rate limits and 5xx answers are still left to auto-retry.
 *
 * Also holds the send throttler setup.
 */
import { apiThrottler } from "@grammyjs/transformer-throttler";
import { HttpError, type Transformer } from "grammy";
import { createLogger, describeError } from "./logger.js";

const log = createLogger("telegram");

type Signal = Parameters<Transformer>[3];

function pause(ms: number, signal: Signal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("Request aborted while waiting to retry"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function networkRetry(opts: { firstDelayMs?: number; maxDelayMs?: number } = {}): Transformer {
  const firstDelay = opts.firstDelayMs ?? 1000;
  const maxDelay = opts.maxDelayMs ?? 30_000;
  let downSince: number | undefined;

  return async (prev, method, payload, signal) => {
    for (let delay = firstDelay; ; delay = Math.min(delay * 2, maxDelay)) {
      try {
        const result = await prev(method, payload, signal);
        if (downSince !== undefined) {
          log.info(`Telegram is reachable again after ${Math.round((Date.now() - downSince) / 1000)}s`);
          downSince = undefined;
        }
        return result;
      } catch (err) {
        if (!(err instanceof HttpError) || signal?.aborted) throw err;
        if (downSince === undefined) {
          downSince = Date.now();
          log.warn(`Cannot reach Telegram, retrying until it answers: ${describeError(err)}`);
        }
        await pause(delay, signal);
      }
    }
  };
}

/** Calls that post no message, so they do not use up Telegram's limit of about 20 per minute in a group. */
const UNTHROTTLED = new Set(["setMessageReaction", "getChatAdministrators", "getChat", "unpinChatMessage", "deleteMessage"]);

/**
 * The standard throttler queues every call that names a chat. Permission checks and the 👌 on a
 * reply would then wait behind (and take slots from) visitor messages, so they skip the queue.
 */
export function messageThrottler(): Transformer {
  const throttled = apiThrottler();
  return (prev, method, payload, signal) =>
    UNTHROTTLED.has(method) ? prev(method, payload, signal) : throttled(prev, method, payload, signal);
}
