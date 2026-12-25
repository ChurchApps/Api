import { slowRequestThreshold } from "../../../shared/helpers/SlowRequestLogger.js";

// Per-step timing for one message post. A slow post logs `SLOW_MESSAGE <route> <ms>ms <counts> <steps>`;
// only fixed step names and numbers go into it - never a church, conversation, person or message text.
export class MessagePostTimer {
  private start = Date.now();
  private steps = new Map<string, { calls: number; maxMs: number }>();
  private counts = new Map<string, number>();

  constructor(readonly route: string) {}

  timed<T>(step: string, work: () => Promise<T>): Promise<T> {
    const started = Date.now();
    return Promise.resolve(work()).finally(() => {
      const timing = this.steps.get(step) ?? { calls: 0, maxMs: 0 };
      timing.calls++;
      timing.maxMs = Math.max(timing.maxMs, Date.now() - started);
      this.steps.set(step, timing);
    });
  }

  // Keeps the largest value seen, so a batch reports its biggest conversation or audience.
  count(key: string, value: number | null | undefined) {
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    this.counts.set(key, Math.max(this.counts.get(key) ?? 0, value));
  }

  finish() {
    const ms = Date.now() - this.start;
    if (ms < slowRequestThreshold()) return;
    const counts = [...this.counts].map(([key, value]) => `${key}=${value}`);
    const steps = [...this.steps].map(([step, t]) => `${step}=${t.calls}x/${t.maxMs}ms`);
    console.log(`SLOW_MESSAGE ${this.route} ${ms}ms ${[...counts, ...steps].join(" ") || "none"}`);
  }
}
