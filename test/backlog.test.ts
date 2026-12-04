import { describe, expect, it, vi } from "vitest";
import { createBacklogMonitor } from "../src/backlog.js";

describe("backlog monitor", () => {
  it("counts only calls to the group and warns once per interval", async () => {
    let t = 0;
    const monitor = createBacklogMonitor(-1001, { warnAt: 3, warnEveryMs: 1000, now: () => t });
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const releases: (() => void)[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prev: any = () => new Promise((resolve) => releases.push(() => resolve({ ok: true, result: true })));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = (payload: any) => (monitor.transformer as any)(prev, "sendMessage", payload);

    void call({ chat_id: 42 });
    const calls = [1, 2, 3, 4].map(() => call({ chat_id: -1001 }));
    expect(monitor.pending).toBe(4);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("queued"))).toHaveLength(1);

    for (const release of releases) release();
    await Promise.all(calls);
    expect(monitor.pending).toBe(0);
    warn.mockRestore();
  });
});
