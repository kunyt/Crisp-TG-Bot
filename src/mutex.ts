/**
 * Per-key FIFO mutex: work for the same Crisp conversation runs one at a time, in arrival order,
 * while different conversations proceed in parallel.
 */
export class KeyedMutex {
  private tails = new Map<string, Promise<void>>();

  /** Resolves when all work queued so far has finished (used on shutdown). */
  async idle(): Promise<void> {
    while (this.tails.size) await Promise.all(this.tails.values());
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
