/** Telegram HTML helpers. Every piece of external text goes through `esc`. */
import type { ConversationMeta } from "crisp-api";

export const TG_TEXT_LIMIT = 4096;
export const TG_CAPTION_LIMIT = 1024;
export const TG_TOPIC_NAME_LIMIT = 128;

export function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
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

export function renderHeader(meta: ConversationMeta, nickname: string, websiteId: string, sessionId: string): string {
  const lines = [`📠 <b>Crisp 会话</b> · ${esc(nickname)}`, ""];
  const add = (icon: string, label: string, value: unknown) => {
    if (value === undefined || value === null || value === "") return;
    lines.push(`${icon} <b>${label}</b>：${esc(value)}`);
  };

  add("📧", "邮箱", meta.email);
  add("📱", "电话", meta.phone);
  add("🏷", "主题", meta.subject);
  const geo = meta.device?.geolocation ?? {};
  add("📍", "位置", [geo.country, geo.region, geo.city].filter(Boolean).join(" "));
  const system = meta.device?.system ?? {};
  add("💻", "设备", [system.os?.name, system.browser?.name].filter(Boolean).join(" / "));
  add("🔖", "标签", (meta.segments ?? []).join(", "));

  // V2Board-compatible fields first, then any other custom data.
  const data = meta.data ?? {};
  if ("Plan" in data) add("🪪", "套餐", data.Plan);
  if ("UsedTraffic" in data && "AllTraffic" in data) add("🗒", "流量", `${data.UsedTraffic} / ${data.AllTraffic}`);
  const shown = new Set(["Plan", "UsedTraffic", "AllTraffic"]);
  for (const [key, value] of Object.entries(data).slice(0, 12)) {
    if (!shown.has(key)) add("▫️", esc(key), value);
  }

  lines.push(`\n<a href="${esc(dashboardUrl(websiteId, sessionId))}">在 Crisp 中打开</a>`);
  return lines.join("\n");
}

export const HELP_TEXT = [
  "在会话话题中直接发送文字或图片即可回复访客。",
  "",
  "/ai — 开关本会话的 AI 自动回复",
  "/info — 刷新访客信息",
  "/close — 在 Crisp 中标记会话已解决并关闭话题",
].join("\n");
