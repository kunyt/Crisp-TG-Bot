/** Keyword auto-replies with a per-conversation cooldown. */
export class AutoReplier {
  private readonly rules: { words: string[]; reply: string }[] = [];
  private lastFired = new Map<string, number>();

  constructor(
    rules: Record<string, string>,
    private readonly cooldownSeconds = 600,
  ) {
    for (const [keywords, reply] of Object.entries(rules)) {
      const words = keywords.split("|").map((w) => w.trim().toLowerCase()).filter(Boolean);
      if (words.length) this.rules.push({ words, reply });
    }
  }

  get size(): number {
    return this.rules.length;
  }

  match(sessionId: string, text: string, nowSeconds = Date.now() / 1000): string | undefined {
    const lowered = text.toLowerCase();
    const index = this.rules.findIndex((rule) => rule.words.some((w) => lowered.includes(w)));
    if (index === -1) return undefined;
    const key = `${sessionId}\u0000${index}`;
    const last = this.lastFired.get(key);
    if (last !== undefined && nowSeconds - last < this.cooldownSeconds) return undefined;
    this.lastFired.set(key, nowSeconds);
    if (this.lastFired.size > 10_000) {
      for (const [k, t] of this.lastFired) if (nowSeconds - t >= this.cooldownSeconds) this.lastFired.delete(k);
    }
    return this.rules[index]!.reply;
  }
}
