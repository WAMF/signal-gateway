import type { Clock } from "./types";

/** A clock a test moves by hand. */
export class ManualClock implements Clock {
  private ms = 1_000_000;
  private timers: { at: number; fn: () => void; live: boolean }[] = [];

  /** The current time of the manual clock, in milliseconds since the epoch. */
  now(): number {
    return this.ms;
  }

  setTimeout(fn: () => void, delay: number): () => void {
    const timer = { at: this.ms + delay, fn, live: true };
    this.timers.push(timer);
    return () => {
      timer.live = false;
    };
  }

  /** Move time forward and run each timer that falls due, in order. */
  advance(ms: number): void {
    const target = this.ms + ms;
    for (;;) {
      const due = this.timers.filter((t) => t.live && t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.ms = due.at;
      due.live = false;
      due.fn();
    }
    this.ms = target;
    this.timers = this.timers.filter((t) => t.live);
  }
}

/** Let queued promise callbacks run. */
export const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
