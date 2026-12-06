export interface TimerHandle {
  cancel(): void;
}

export interface Clock {
  now(): Date;
  nowMs(): number;
  setTimeout(callback: () => void, delayMs: number): TimerHandle;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  nowMs(): number {
    return Date.now();
  }

  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    const id = setTimeout(callback, Math.max(0, delayMs));
    return {
      cancel: () => clearTimeout(id),
    };
  }
}

interface FakeTimerEntry {
  id: number;
  fireAtMs: number;
  cancelled: boolean;
  callback: () => void;
}

/**
 * Deterministic virtual clock for domain & concurrency unit tests
 * (zero real wall-clock delays or flaky sleep calls).
 */
export class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers: FakeTimerEntry[] = [];

  constructor(initialTimeIso = "2026-01-01T00:00:00.000Z") {
    this.currentMs = new Date(initialTimeIso).getTime();
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    const entry: FakeTimerEntry = {
      id: this.nextId++,
      fireAtMs: this.currentMs + Math.max(0, delayMs),
      cancelled: false,
      callback,
    };
    this.timers.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  }

  /**
   * Advances virtual time by deltaMs, firing all due timers in exact chronological order.
   */
  async advanceBy(deltaMs: number): Promise<void> {
    const targetMs = this.currentMs + Math.max(0, deltaMs);

    while (true) {
      // Remove cancelled entries
      this.timers = this.timers.filter((t) => !t.cancelled);
      this.timers.sort((a, b) => a.fireAtMs - b.fireAtMs || a.id - b.id);

      const next = this.timers[0];
      if (!next || next.fireAtMs > targetMs) {
        break;
      }

      this.timers.shift();
      if (next.cancelled) continue;

      this.currentMs = next.fireAtMs;
      next.callback();
      // Flush microtasks so async actor handlers triggered by timers can settle
      await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    this.currentMs = targetMs;
    await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  pendingCount(): number {
    return this.timers.filter((t) => !t.cancelled).length;
  }
}
