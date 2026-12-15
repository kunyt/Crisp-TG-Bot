/** Telegram HTML helpers. Every piece of external text goes through `esc`. */
import type { ConversationMeta } from "crisp-api";

export const TG_TEXT_LIMIT = 4096;
export const TG_CAPTION_LIMIT = 1024;
export const TG_TOPIC_NAME_LIMIT = 128;

/** Escape text for Telegram HTML, including quotes so it is also safe inside attributes. */
export function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** At most `max` UTF-16 units of `text`, never half an emoji (Telegram rejects invalid Unicode). */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Longest link shown as a link; a longer one could be cut inside its HTML tag. */
const MAX_LINK_LENGTH = 2000;
const MAX_NAME_LENGTH = 100;
/** Visitors can set their own profile data: keep one long value from blocking the whole header. */
const MAX_HEADER_VALUE = 150;
const MAX_HEADER_KEY = 40;

/** The URL if it is a valid http(s) URL, otherwise undefined (blocks javascript:, tg:, data: ...). */
export function safeUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A link to a visitor-supplied URL that always shows the real host next to the visitor-chosen
 * name, so a file called "invoice.pdf" cannot hide where it really points. Non-http(s) URLs are
 * shown as plain text, never as a link.
 */
export function visitorLink(rawUrl: unknown, name: string): string {
  const url = safeUrl(rawUrl);
  name = clip(name, MAX_NAME_LENGTH);
  if (!url) return `${esc(name || "文件")}（无效链接：${esc(clip(String(rawUrl ?? ""), 200))}）`;
  if (esc(url.href).length > MAX_LINK_LENGTH) return `${esc(name || "文件")}（链接过长，请在 Crisp 中查看，来自 ${esc(url.host)}）`;
  return `<a href="${esc(url.href)}">${esc(name || clip(url.pathname.split("/").pop() ?? "", MAX_NAME_LENGTH) || url.host)}</a>（来自 ${esc(url.host)}）`;
}

/**
 * Split already-escaped text into chunks of at most `limit` characters, preferring newlines
 * and never cutting inside an HTML entity such as `&lt;`.
 */
export function splitHtml(text: string, limit = TG_TEXT_LIMIT): string[] {
  const chunks: string[] = [];
  while (text.length > limit) {
    let cut = text.lastIndexOf("\n", limit);
    if (cut < limit / 2) {
      cut = limit;
      const amp = text.lastIndexOf("&", cut - 1);
      if (amp !== -1 && amp >= cut - 8 && !text.slice(amp, cut).includes(";")) cut = amp;
      else cut = clip(text, cut).length;
    }
    chunks.push(text.slice(0, cut));
    text = text.slice(cut).replace(/^\n+/, "");
  }
  if (text || chunks.length === 0) chunks.push(text);
  return chunks;
}

export function topicName(nickname: string | null | undefined, sessionId: string): string {
  const name = (nickname ?? "").trim() || `访客 ${sessionId.slice(-6)}`;
  return [...name].slice(0, TG_TOPIC_NAME_LIMIT).join("");
}

/** Short local date-time for a Crisp timestamp (milliseconds), e.g. "12/04 14:05". */
export function formatTimestamp(ms: number | undefined): string {
  if (!ms) return "";
  return new Date(ms).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}

export const dashboardUrl = (websiteId: string, sessionId: string) =>
  `https://app.crisp.chat/website/${websiteId}/inbox/${sessionId}/`;

/** Visitor details that can be shown in the topic header (`bot.headerFields`). */
export const HEADER_FIELDS = ["email", "phone", "subject", "location", "device", "segments", "data"] as const;
export type HeaderField = (typeof HEADER_FIELDS)[number];

export function renderHeader(
  meta: ConversationMeta,
  nickname: string,
  websiteId: string,
  sessionId: string,
  fields: readonly HeaderField[] = HEADER_FIELDS,
): string {
  const lines = [`📠 <b>Crisp 会话</b> · ${esc(nickname)}`, ""];
  const show = new Set(fields);
  const add = (field: HeaderField, icon: string, label: string, value: unknown) => {
    if (!show.has(field) || value === undefined || value === null || value === "") return;
    lines.push(`${icon} <b>${label}</b>：${esc(clip(String(value), MAX_HEADER_VALUE))}`);
  };

  add("email", "📧", "邮箱", meta.email);
  add("phone", "📱", "电话", meta.phone);
  add("subject", "🏷", "主题", meta.subject);
  const geo = meta.device?.geolocation ?? {};
  add("location", "📍", "位置", [geo.country, geo.region, geo.city].filter(Boolean).join(" "));
  const system = meta.device?.system ?? {};
  add("device", "💻", "设备", [system.os?.name, system.browser?.name].filter(Boolean).join(" / "));
  add("segments", "🔖", "标签", (meta.segments ?? []).join(", "));

  // V2Board-compatible fields first, then any other custom data.
  const data = meta.data ?? {};
  if ("Plan" in data) add("data", "🪪", "套餐", data.Plan);
  if ("UsedTraffic" in data && "AllTraffic" in data) add("data", "🗒", "流量", `${data.UsedTraffic} / ${data.AllTraffic}`);
  const shown = new Set(["Plan", "UsedTraffic", "AllTraffic"]);
  for (const [key, value] of Object.entries(data).slice(0, 12)) {
    if (!shown.has(key)) add("data", "▫️", esc(clip(key, MAX_HEADER_KEY)), value);
  }

  lines.push(`\n<a href="${esc(dashboardUrl(websiteId, sessionId))}">在 Crisp 中打开</a>`);
  return lines.join("\n");
}

export const HELP_TEXT = [
  "在会话话题中直接发送文字或图片即可回复访客（仅群管理员或配置的客服）。",
  "加粗、斜体、链接等格式会同步给访客；编辑已发出的消息不会同步。",
  "AI 草稿需要点「发送给访客」后才会发出。",
  "在 Crisp 网页端的回复会以静默消息同步到话题（可在配置中关闭）。",
  "",
  "/ai — 开关本会话的 AI 自动回复",
  "/info — 刷新访客信息",
  "/close — 在 Crisp 中标记会话已解决并关闭话题",
  "/delete — 在 Crisp 中标记会话已解决并删除话题（需确认，Crisp 中的记录保留）",
].join("\n");
