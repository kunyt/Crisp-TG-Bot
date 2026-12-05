/**
 * Typed configuration: config.yml + environment overrides (keys of the original bot are still accepted).
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { HEADER_FIELDS, type HeaderField } from "./formatting.js";

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface Config {
  bot: {
    token: string;
    groupId: number;
    /** Telegram user ids allowed to act as operators; empty = the group's administrators. */
    admins: number[];
    /** Let every group member act as an operator (the behaviour of old versions). */
    allowAllMembers: boolean;
    /** Visitor details shown in the topic header. */
    headerFields: HeaderField[];
    /** Connect over IPv4 only (servers with broken IPv6). */
    forceIPv4: boolean;
  };
  crisp: {
    id: string;
    key: string;
    website: string;
    /** "{name}" is replaced with the Telegram operator's display name. */
    operatorName: string;
    operatorAvatar?: string;
    botName: string;
    botAvatar?: string;
    /** Copy replies typed in the Crisp dashboard into the Telegram topic. */
    mirrorOperatorMessages: boolean;
    /** Close the Telegram topic when the conversation is resolved in Crisp. */
    closeTopicOnResolve: boolean;
  };
  openai: {
    apiKey?: string;
    baseUrl?: string;
    model: string;
    payload: string;
    defaultEnabled: boolean;
    pauseOnOperatorReply: boolean;
    historySize: number;
    timeoutMs: number;
    /** "draft": operators approve every AI answer before it is sent; "auto": sent at once. */
    mode: "draft" | "auto";
    /** Cap on the length of an answer, 0 = no cap. */
    maxTokens: number;
    /** Longer visitor messages are cut before they are sent to the AI. */
    maxInputChars: number;
    /** AI answers per conversation per hour, 0 = unlimited. */
    sessionHourlyLimit: number;
    /** AI answers per day for the whole bot, 0 = unlimited. */
    dailyLimit: number;
    /** An answer containing any of these words is never sent automatically. */
    blockedWords: string[];
  };
  easyimages: { apiUrl?: string; apiToken?: string; sendAs: "markdown" | "file" };
  /** "keyword1|keyword2" -> reply */
  autoreply: { rules: Record<string, string>; cooldownSeconds: number };
  /**
   * How updates arrive. "polling": the bot connects out to Telegram (long polling) and Crisp
   * (WebSocket), no inbound port needed. "webhook": Telegram and Crisp push to `publicUrl`, which a
   * reverse proxy (Nginx) forwards to `listen:port`.
   */
  server: {
    mode: "polling" | "webhook";
    /** https://bot.example.com (no trailing slash); required in webhook mode. */
    publicUrl: string;
    listen: string;
    port: number;
    /** Secret Telegram sends in X-Telegram-Bot-Api-Secret-Token; derived from the bot token when empty. */
    telegramSecret: string;
    /** Secret part of the Crisp hook URL; derived from the plugin key when empty. */
    crispPathToken: string;
    /** Crisp plugin Web Hooks signing secret; when set, every Crisp hook must carry a valid signature. */
    crispSigningSecret: string;
  };
  /** timezone: IANA name used for times shown to operators and for the daily AI limit; "" = system. */
  app: { dataDir: string; sessionExpireDays: number; logLevel: string; timezone: string };
}

export const databasePath = (cfg: Config) => path.join(cfg.app.dataDir, "sessions.sqlite3");
export const aiEnabled = (cfg: Config) => Boolean(cfg.openai.apiKey);
export const imagesEnabled = (cfg: Config) => Boolean(cfg.easyimages.apiUrl && cfg.easyimages.apiToken);

type Env = Record<string, string | undefined>;
type Section = Record<string, unknown>;

const isEmpty = (v: unknown) => v === undefined || v === null || v === "";

function pick(section: Section, ...names: string[]): unknown {
  for (const name of names) if (!isEmpty(section[name])) return section[name];
  return undefined;
}

function str(value: unknown, fallback = ""): string {
  return isEmpty(value) ? fallback : String(value).trim();
}

function optional(value: unknown): string | undefined {
  return isEmpty(value) ? undefined : String(value).trim();
}

function bool(value: unknown, fallback: boolean): boolean {
  if (isEmpty(value)) return fallback;
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on", "y"].includes(String(value).trim().toLowerCase());
}

function int(value: unknown, name: string, fallback?: number): number {
  if (isEmpty(value)) {
    if (fallback === undefined) throw new ConfigError(`${name} is required`);
    return fallback;
  }
  const n = Number(String(value).trim());
  if (!Number.isInteger(n)) throw new ConfigError(`${name} must be an integer, got ${JSON.stringify(value)}`);
  return n;
}

function num(value: unknown, name: string, fallback: number): number {
  if (isEmpty(value)) return fallback;
  const n = Number(String(value).trim());
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError(`${name} must be a positive number, got ${JSON.stringify(value)}`);
  return n;
}

function strList(value: unknown): string[] {
  if (isEmpty(value)) return [];
  const items = Array.isArray(value) ? value : String(value).split(/[,;|\n]/);
  return items.map((x) => String(x).trim()).filter(Boolean);
}

function intList(value: unknown): number[] {
  if (isEmpty(value)) return [];
  const items = Array.isArray(value) ? value : String(value).split(/[,;]/);
  return items.map((x) => String(x).trim()).filter(Boolean).map((x) => int(x, "bot.admins"));
}

function rules(value: unknown): Record<string, string> {
  if (isEmpty(value)) return {};
  if (typeof value === "string") {
    // Environment variable: a YAML/JSON mapping. "\0" prefixes from the old compose example are stripped.
    const cleaned = value
      .split(/\r?\n/)
      .map((line) => line.replaceAll("\\0", "").trim())
      .join("\n");
    value = YAML.parse(cleaned) ?? {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError("autoreply rules must be a mapping of 'keywords' -> 'reply'");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (k.trim() && !isEmpty(v)) out[k] = String(v);
  return out;
}

export function loadConfig(file?: string, env: Env = process.env): Config {
  const configFile = file ?? env.CONFIG_FILE ?? "config.yml";
  let raw: Section = {};
  if (configFile && existsSync(configFile)) {
    const parsed: unknown = YAML.parse(readFileSync(configFile, "utf8")) ?? {};
    if (typeof parsed !== "object" || Array.isArray(parsed)) throw new ConfigError(`${configFile} must contain a mapping`);
    raw = parsed as Section;
  }
  const section = (name: string) => (raw[name] ?? {}) as Section;
  const bot = section("bot");
  const crisp = section("crisp");
  const oai = section("openai");
  const img = section("easyimages");
  const auto = section("autoreply");
  const app = section("app");
  const server = section("server");

  // Old format: autoreply is directly the rule mapping.
  const newAutoFormat = typeof auto.rules === "object" && auto.rules !== null;
  const autoRules = newAutoFormat ? auto.rules : auto;
  const autoCooldown = newAutoFormat ? auto.cooldown : undefined;

  const e = (...names: string[]) => {
    for (const name of names) if (!isEmpty(env[name])) return env[name];
    return undefined;
  };

  const sendAs = str(e("EASYIMAGES_SEND_AS") ?? pick(img, "sendAs"), "markdown").toLowerCase();
  const cfg: Config = {
    bot: {
      token: str(e("BOT_TOKEN") ?? pick(bot, "token")),
      groupId: int(e("BOT_GROUPID", "BOT_GROUP_ID") ?? pick(bot, "groupId", "group_id"), "bot.groupId"),
      admins: intList(e("BOT_ADMINS") ?? pick(bot, "admins")),
      allowAllMembers: bool(e("BOT_ALLOW_ALL_MEMBERS") ?? pick(bot, "allowAllMembers"), false),
      forceIPv4: bool(e("BOT_FORCE_IPV4", "FORCE_IPV4") ?? pick(bot, "forceIPv4", "force_ipv4"), false),
      headerFields: (isEmpty(e("BOT_HEADER_FIELDS") ?? pick(bot, "headerFields"))
        ? [...HEADER_FIELDS]
        : strList(e("BOT_HEADER_FIELDS") ?? pick(bot, "headerFields")).map((f) => f.toLowerCase())) as HeaderField[],
    },
    crisp: {
      id: str(e("CRISP_ID") ?? pick(crisp, "id")),
      key: str(e("CRISP_KEY") ?? pick(crisp, "key")),
      website: str(e("CRISP_WEBSITE") ?? pick(crisp, "website")),
      operatorName: str(e("CRISP_OPERATOR_NAME") ?? pick(crisp, "operatorName"), "人工客服"),
      operatorAvatar: optional(e("CRISP_OPERATOR_AVATAR") ?? pick(crisp, "operatorAvatar")),
      botName: str(e("CRISP_BOT_NAME") ?? pick(crisp, "botName"), "智能客服"),
      botAvatar: optional(e("CRISP_BOT_AVATAR") ?? pick(crisp, "botAvatar")),
      mirrorOperatorMessages: bool(e("CRISP_MIRROR_OPERATOR") ?? pick(crisp, "mirrorOperatorMessages"), true),
      closeTopicOnResolve: bool(e("CRISP_CLOSE_ON_RESOLVE") ?? pick(crisp, "closeTopicOnResolve"), true),
    },
    openai: {
      apiKey: optional(e("OPENAI_APIKEY", "OPENAI_API_KEY") ?? pick(oai, "apiKey", "api_key")),
      baseUrl: optional(e("OPENAI_BASEURL", "OPENAI_BASE_URL") ?? pick(oai, "baseUrl", "base_url")),
      model: str(e("OPENAI_MODEL") ?? pick(oai, "model"), "gpt-4o-mini"),
      payload: str(e("OPENAI_PAYLOAD") ?? pick(oai, "payload")).replaceAll("\\0", "").trim(),
      defaultEnabled: bool(e("OPENAI_DEFAULT_ENABLED") ?? pick(oai, "defaultEnabled"), false),
      pauseOnOperatorReply: bool(e("OPENAI_PAUSE_ON_OPERATOR_REPLY") ?? pick(oai, "pauseOnOperatorReply"), true),
      historySize: int(e("OPENAI_HISTORY_SIZE") ?? pick(oai, "historySize"), "openai.historySize", 10),
      timeoutMs: num(e("OPENAI_TIMEOUT") ?? pick(oai, "timeout"), "openai.timeout", 30) * 1000,
      mode: str(e("OPENAI_MODE") ?? pick(oai, "mode"), "draft").toLowerCase() as "draft" | "auto",
      maxTokens: int(e("OPENAI_MAX_TOKENS") ?? pick(oai, "maxTokens"), "openai.maxTokens", 800),
      maxInputChars: int(e("OPENAI_MAX_INPUT_CHARS") ?? pick(oai, "maxInputChars"), "openai.maxInputChars", 2000),
      sessionHourlyLimit: int(e("OPENAI_SESSION_HOURLY_LIMIT") ?? pick(oai, "sessionHourlyLimit"), "openai.sessionHourlyLimit", 20),
      dailyLimit: int(e("OPENAI_DAILY_LIMIT") ?? pick(oai, "dailyLimit"), "openai.dailyLimit", 500),
      blockedWords: strList(e("OPENAI_BLOCKED_WORDS") ?? pick(oai, "blockedWords")),
    },
    easyimages: {
      apiUrl: optional(e("EASYIMAGES_API_URL", "EasyImages_apiUrl") ?? pick(img, "apiUrl")),
      apiToken: optional(e("EASYIMAGES_API_TOKEN", "EasyImages_apiToken") ?? pick(img, "apiToken")),
      sendAs: sendAs as "markdown" | "file",
    },
    autoreply: {
      rules: rules(e("AUTOREPLY") ?? autoRules),
      cooldownSeconds: int(e("AUTOREPLY_COOLDOWN") ?? autoCooldown, "autoreply.cooldown", 600),
    },
    server: {
      mode: str(e("SERVER_MODE") ?? pick(server, "mode"), "polling").toLowerCase() as "polling" | "webhook",
      publicUrl: str(e("SERVER_PUBLIC_URL") ?? pick(server, "publicUrl")).replace(/\/+$/, ""),
      listen: str(e("SERVER_LISTEN") ?? pick(server, "listen"), "127.0.0.1"),
      port: int(e("SERVER_PORT", "PORT") ?? pick(server, "port"), "server.port", 3000),
      telegramSecret: str(e("SERVER_TELEGRAM_SECRET") ?? pick(server, "telegramSecret")),
      crispPathToken: str(e("SERVER_CRISP_PATH_TOKEN") ?? pick(server, "crispPathToken")),
      crispSigningSecret: str(e("SERVER_CRISP_SIGNING_SECRET", "CRISP_HOOK_SECRET") ?? pick(server, "crispSigningSecret")),
    },
    app: {
      dataDir: str(e("DATA_DIR") ?? pick(app, "dataDir"), "."),
      sessionExpireDays: int(e("SESSION_EXPIRE_DAYS") ?? pick(app, "sessionExpireDays"), "app.sessionExpireDays", 30),
      logLevel: str(e("LOG_LEVEL") ?? pick(app, "logLevel"), "info").toLowerCase(),
      timezone: str(e("APP_TIMEZONE") ?? pick(app, "timezone")),
    },
  };
  validate(cfg);
  return cfg;
}

export function validate(cfg: Config): void {
  const problems: string[] = [];
  if (!cfg.bot.token.includes(":")) problems.push("bot.token / BOT_TOKEN is missing or malformed");
  if (cfg.bot.groupId >= 0) problems.push("bot.groupId / BOT_GROUPID must be the negative id of a forum supergroup");
  for (const name of ["id", "key", "website"] as const) {
    if (!cfg.crisp[name]) problems.push(`crisp.${name} / CRISP_${name.toUpperCase()} is required`);
  }
  if (!["markdown", "file"].includes(cfg.easyimages.sendAs)) problems.push("easyimages.sendAs must be 'markdown' or 'file'");
  if (cfg.openai.historySize < 0) problems.push("openai.historySize must be >= 0");
  if (!["draft", "auto"].includes(cfg.openai.mode)) problems.push("openai.mode must be 'draft' or 'auto'");
  for (const name of ["maxTokens", "sessionHourlyLimit", "dailyLimit"] as const) {
    if (cfg.openai[name] < 0) problems.push(`openai.${name} must be >= 0`);
  }
  if (cfg.openai.maxInputChars < 1) problems.push("openai.maxInputChars must be >= 1");
  if (cfg.autoreply.cooldownSeconds < 0) problems.push("autoreply.cooldown must be >= 0");
  if (cfg.app.timezone) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: cfg.app.timezone });
    } catch {
      problems.push(`app.timezone: unknown time zone ${JSON.stringify(cfg.app.timezone)} (e.g. Asia/Shanghai)`);
    }
  }
  if (cfg.app.sessionExpireDays < 0) problems.push("app.sessionExpireDays must be >= 0 (0 = never)");
  if (!["debug", "info", "warn", "warning", "error"].includes(cfg.app.logLevel)) {
    problems.push("app.logLevel must be one of debug, info, warn, error");
  }
  if (cfg.easyimages.apiUrl && !/^https?:\/\//i.test(cfg.easyimages.apiUrl)) {
    problems.push("easyimages.apiUrl must start with http:// or https://");
  }
  if (!["polling", "webhook"].includes(cfg.server.mode)) problems.push("server.mode must be 'polling' or 'webhook'");
  if (cfg.server.port < 1 || cfg.server.port > 65535) problems.push("server.port must be between 1 and 65535");
  if (cfg.server.mode === "webhook") {
    let url: URL | undefined;
    try {
      url = new URL(cfg.server.publicUrl);
    } catch {
      // reported below
    }
    if (!url || url.protocol !== "https:" || url.search || url.hash) {
      problems.push("server.publicUrl / SERVER_PUBLIC_URL must be the https:// address of this bot (e.g. https://bot.example.com) in webhook mode");
    }
  }
  if (cfg.server.telegramSecret && !/^[A-Za-z0-9_-]{16,256}$/.test(cfg.server.telegramSecret)) {
    problems.push("server.telegramSecret must be 16-256 characters of A-Z, a-z, 0-9, _ and -");
  }
  if (cfg.server.crispPathToken && !/^[A-Za-z0-9_-]{16,128}$/.test(cfg.server.crispPathToken)) {
    problems.push("server.crispPathToken must be 16-128 characters of A-Z, a-z, 0-9, _ and -");
  }
  const unknown = cfg.bot.headerFields.filter((f) => !(HEADER_FIELDS as readonly string[]).includes(f));
  if (unknown.length) problems.push(`bot.headerFields: unknown ${unknown.join(", ")} (allowed: ${HEADER_FIELDS.join(", ")})`);
  if (problems.length) throw new ConfigError(`Invalid configuration:\n  - ${problems.join("\n  - ")}`);
}
