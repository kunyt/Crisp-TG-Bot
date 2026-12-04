/**
 * Who may act as an operator (reply to visitors, run topic commands, press buttons).
 *
 * - `bot.admins` set: only those Telegram user ids.
 * - otherwise: the group's administrators (fetched from Telegram and cached).
 * - `bot.allowAllMembers: true`: every group member, the behaviour of old versions.
 */
import type { Api } from "grammy";
import { createLogger, describeError } from "./logger.js";

const log = createLogger("access");

const CACHE_TTL_MS = 5 * 60_000;
/** An unknown user triggers a refresh, but not more often than this. */
const MISS_REFRESH_MS = 60_000;

export type AdminApi = Pick<Api, "getChatAdministrators">;

export interface Actor {
  userId?: number;
  isBot?: boolean;
  /** Set when an anonymous admin posts as the group itself. */
  senderChatId?: number;
}

export class AccessControl {
  private admins = new Set<number>();
  private fetchedAt = -Infinity;
  private refreshing?: Promise<void>;

  constructor(
    private readonly api: AdminApi,
    private readonly groupId: number,
    private readonly cfg: { admins: number[]; allowAllMembers: boolean },
    private readonly now: () => number = Date.now,
  ) {}

  /** Short description for the startup log. */
  describe(): string {
    if (this.cfg.admins.length) return `${this.cfg.admins.length} configured operators`;
    return this.cfg.allowAllMembers ? "all group members" : "group administrators";
  }

  async allowed(actor: Actor): Promise<boolean> {
    // Anonymous admins post as the group itself; only admins can do that.
    if (actor.senderChatId === this.groupId) return true;
    if (actor.userId === undefined || actor.isBot) return false;
    if (this.cfg.admins.length) return this.cfg.admins.includes(actor.userId);
    if (this.cfg.allowAllMembers) return true;

    const age = this.now() - this.fetchedAt;
    if (age > CACHE_TTL_MS || (!this.admins.has(actor.userId) && age > MISS_REFRESH_MS)) await this.refresh();
    return this.admins.has(actor.userId);
  }

  private refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        const members = await this.api.getChatAdministrators(this.groupId);
        this.admins = new Set(members.filter((m) => !m.user.is_bot).map((m) => m.user.id));
        this.fetchedAt = this.now();
      } catch (err) {
        // Keep the last known list; with none, nobody is allowed (fail closed).
        log.warn(`Could not load the group administrators: ${describeError(err)}`);
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }
}
