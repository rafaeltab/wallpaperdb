/**
 * TimerService — abstraction over Node.js timer globals.
 *
 * Inject this into any class that calls setInterval/setTimeout so that tests
 * can swap in FakeTimerService and control time deterministically without
 * touching global timers (which would freeze PostgreSQL, NATS, and S3
 * drivers used in integration tests).
 */
export interface TimerService {
  setInterval(callback: () => void | Promise<void>, ms: number): NodeJS.Timeout;
  clearInterval(handle: NodeJS.Timeout): void;
  setTimeout(callback: () => void | Promise<void>, ms: number): NodeJS.Timeout;
  clearTimeout(handle: NodeJS.Timeout): void;
}

// ─────────────────────────────────────────────────────────────────────────────
// SystemTimerService — production implementation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Production implementation that delegates directly to the Node.js globals.
 */
export class SystemTimerService implements TimerService {
  setInterval(callback: () => void | Promise<void>, ms: number): NodeJS.Timeout {
    return setInterval(callback, ms);
  }

  clearInterval(handle: NodeJS.Timeout): void {
    clearInterval(handle);
  }

  setTimeout(callback: () => void | Promise<void>, ms: number): NodeJS.Timeout {
    return setTimeout(callback, ms);
  }

  clearTimeout(handle: NodeJS.Timeout): void {
    clearTimeout(handle);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// FakeTimerService — test implementation
// ─────────────────────────────────────────────────────────────────────────────

interface TimerEntry {
  callback: () => void | Promise<void>;
  fireAt: number;
  active: boolean;
}

interface IntervalEntry extends TimerEntry {
  intervalMs: number;
}

/**
 * Test implementation with a manually-advanced synthetic clock.
 *
 * Key contract: `tickAsync(ms)` advances the fake clock by `ms` milliseconds,
 * fires **all** due callbacks in chronological order, and `await`s each
 * resulting promise before returning. This means that by the time `tickAsync`
 * resolves, every side-effect triggered by those callbacks (e.g. database
 * writes, NATS publishes) has fully completed.
 */
export class FakeTimerService implements TimerService {
  private currentTime = 0;
  private intervals = new Map<NodeJS.Timeout, IntervalEntry>();
  private timeouts = new Map<NodeJS.Timeout, TimerEntry>();
  private nextHandle = 1;

  // ── public API ────────────────────────────────────────────────────────────

  setInterval(callback: () => void | Promise<void>, ms: number): NodeJS.Timeout {
    const handle = this.allocateHandle();
    this.intervals.set(handle, {
      callback,
      intervalMs: ms,
      fireAt: this.currentTime + ms,
      active: true,
    });
    return handle;
  }

  clearInterval(handle: NodeJS.Timeout): void {
    const entry = this.intervals.get(handle);
    if (entry) entry.active = false;
  }

  setTimeout(callback: () => void | Promise<void>, ms: number): NodeJS.Timeout {
    const handle = this.allocateHandle();
    this.timeouts.set(handle, {
      callback,
      fireAt: this.currentTime + ms,
      active: true,
    });
    return handle;
  }

  clearTimeout(handle: NodeJS.Timeout): void {
    const entry = this.timeouts.get(handle);
    if (entry) entry.active = false;
  }

  /**
   * Advance the synthetic clock by `ms` milliseconds.
   *
   * All due interval and timeout callbacks are fired in chronological order.
   * Async callbacks are awaited before the next callback is fired (and before
   * tickAsync returns).  Callbacks registered *during* a tick (e.g. a timeout
   * that registers a new interval) are visible to subsequent ticks but do not
   * fire within the current advance unless they are also due within it.
   */
  async tickAsync(ms: number): Promise<void> {
    const targetTime = this.currentTime + ms;

    // We process time step-by-step: find the earliest next event, jump to
    // it, fire it, repeat until we reach targetTime.
    while (this.currentTime < targetTime) {
      const nextEvent = this.findNextEvent(targetTime);

      if (nextEvent === null) {
        // No more events until targetTime — jump straight there.
        this.currentTime = targetTime;
        break;
      }

      // Advance clock to the event's fire time.
      this.currentTime = nextEvent;

      // Collect all callbacks due at exactly currentTime and fire them.
      await this.fireAllDueAt(this.currentTime);
    }
  }

  /**
   * Current synthetic clock value in milliseconds (starts at 0).
   */
  getTime(): number {
    return this.currentTime;
  }

  /**
   * Reset the fake timer to its initial state (currentTime = 0, no registered
   * intervals or timeouts). Call this in beforeEach to give each test a
   * clean clock.
   */
  reset(): void {
    this.currentTime = 0;
    this.intervals.clear();
    this.timeouts.clear();
    this.nextHandle = 1;
  }

  // ── private helpers ───────────────────────────────────────────────────────

  private allocateHandle(): NodeJS.Timeout {
    // biome-ignore lint/plugin/noTypeAssertion: NodeJS.Timeout cannot be constructed without scheduling a real timer; FakeTimerService issues opaque synthetic handles
    return this.nextHandle++ as unknown as NodeJS.Timeout;
  }

  /**
   * Returns the earliest fire time of any pending event that is ≤ ceiling,
   * or null if there are none.
   */
  private findNextEvent(ceiling: number): number | null {
    let earliest: number | null = null;
    for (const timers of [this.intervals, this.timeouts]) {
      for (const { fireAt, active } of timers.values()) {
        if (active && fireAt <= ceiling) earliest = earlierTime(earliest, fireAt);
      }
    }
    return earliest;
  }

  private async fireAllDueAt(at: number): Promise<void> {
    // Snapshot both lists before callbacks run. Intervals precede timeouts at a tie.
    const scheduled = [
      ...Array.from(this.intervals.keys(), (key) => ({ key, timers: this.intervals })),
      ...Array.from(this.timeouts.keys(), (key) => ({ key, timers: this.timeouts })),
    ];
    for (const { key, timers } of scheduled) {
      // An earlier callback can clear a later timer in this batch.
      const entry = timers.get(key);
      if (!isDue(entry, at)) continue;

      const result = fireTimer(entry, at);
      if (result instanceof Promise) await result;
    }
  }
}

function earlierTime(earliest: number | null, fireAt: number): number {
  return earliest === null || fireAt < earliest ? fireAt : earliest;
}

function isDue(entry: TimerEntry | undefined, at: number): entry is TimerEntry {
  return !!entry?.active && entry.fireAt === at;
}

function fireTimer(entry: TimerEntry | IntervalEntry, at: number): void | Promise<void> {
  if ("intervalMs" in entry) entry.fireAt = at + entry.intervalMs;
  else entry.active = false;
  return entry.callback();
}
