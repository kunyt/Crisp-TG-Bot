/**
 * Telegram message formatting (entities) -> Crisp Markdown, so bold, links and code typed by an
 * operator in Telegram look the same to the visitor. Underline, spoilers and quotes have no
 * reliable Crisp equivalent and are sent as plain text.
 */
import type { MessageEntity } from "grammy/types";

type Marks = [open: string, close: string];

function marks(entity: MessageEntity): Marks | undefined {
  switch (entity.type) {
    case "bold":
      return ["**", "**"];
    case "italic":
      return ["*", "*"];
    case "strikethrough":
      return ["~~", "~~"];
    case "code":
      return ["`", "`"];
    case "pre":
      return ["```" + (entity.language ?? "") + "\n", "\n```"];
    case "text_link":
      // Parentheses would end the Markdown link early.
      return ["[", `](${entity.url.replaceAll("(", "%28").replaceAll(")", "%29")})`];
    default:
      return undefined;
  }
}

export function toCrispMarkdown(text: string, entities: readonly MessageEntity[] = []): string {
  type Edge = { at: number; text: string; open: boolean; length: number; order: number };
  const edges: Edge[] = [];
  entities.forEach((entity, order) => {
    const m = marks(entity);
    if (!m) return;
    let start = entity.offset;
    let end = entity.offset + entity.length;
    // Markdown emphasis does not render with spaces inside the markers ("**word **"); code keeps them.
    if (entity.type !== "pre" && entity.type !== "code") {
      while (start < end && /\s/.test(text[start]!)) start++;
      while (end > start && /\s/.test(text[end - 1]!)) end--;
    }
    if (start >= end) return;
    const length = end - start;
    edges.push({ at: start, text: m[0], open: true, length, order });
    edges.push({ at: end, text: m[1], open: false, length, order });
  });
  // At one position: close before open; close inner (shorter, later) first; open outer (longer) first.
  edges.sort(
    (a, b) =>
      a.at - b.at ||
      Number(a.open) - Number(b.open) ||
      (a.open ? b.length - a.length || a.order - b.order : a.length - b.length || b.order - a.order),
  );
  let out = "";
  let pos = 0;
  for (const edge of edges) {
    out += text.slice(pos, edge.at) + edge.text;
    pos = edge.at;
  }
  return out + text.slice(pos);
}
