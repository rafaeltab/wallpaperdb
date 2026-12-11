import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { githubRequestBudget, stateConnection } from '@wallpaperdb/factory-platform';
import type { RateResponse } from './request-process.js';
import { GitHubAdapterError } from './errors.js';

const number = z.number().nonnegative().finite().safe();
const sample = z.object({ limit: number, remaining: number, reset: number });
const resource = z.object({
  nextAt: number,
  samples: z.array(sample).max(8),
  used: z.boolean().optional(),
});
const stateSchema = z.object({
  version: z.literal(1),
  blockedUntil: number,
  secondaryFailures: z.number().int().min(0).max(32),
  mutationAt: number.default(0),
  resources: z
    .record(z.string().regex(/^[a-z_]{1,48}$/), resource)
    .refine((r) => Object.keys(r).length <= 16),
});
type State = z.infer<typeof stateSchema>;
type Resource = z.infer<typeof resource>;
type Sample = z.infer<typeof sample>;
type Reservation = { at: number; charges: Map<string, { start: number; end: number }> };
const targetFraction = 0.5;
const period = (name: string) => (['search', 'code_search'].includes(name) ? 60_000 : 3_600_000);
const sampleInterval = (name: string, now: number, value: Sample) =>
  Math.ceil(
    value.limit === 0
      ? Math.max(period(name), value.reset - now + 1000)
      : Math.max(
          period(name) / (value.limit * targetFraction),
          (value.reset - now) / (Math.max(1, value.remaining) * targetFraction)
        )
  );

export interface RequestClock {
  now(): number;
  wait(milliseconds: number, signal: AbortSignal): Promise<void>;
}
export const requestClock: RequestClock = {
  now: () => Date.now(),
  wait: (milliseconds, signal) =>
    new Promise((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(
        () => {
          signal.removeEventListener('abort', abort);
          resolve();
        },
        Math.min(milliseconds, 2_147_483_647)
      );
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    }),
};

export function requestBudget(directory: string, clock: RequestClock = requestClock) {
  const value = stateConnection(
    directory,
    (db) => db.select().from(githubRequestBudget).where(eq(githubRequestBudget.id, 1)).get()?.value
  );
  let state: State =
    value === undefined
      ? { version: 1, blockedUntil: 0, secondaryFailures: 0, mutationAt: 0, resources: {} }
      : stateSchema.parse(value);
  const pending = new Set<Reservation>();
  const save = () => {
    state = stateSchema.parse(state);
    stateConnection(directory, (db) =>
      db
        .insert(githubRequestBudget)
        .values({ id: 1, value: state })
        .onConflictDoUpdate({ target: githubRequestBudget.id, set: { value: state } })
        .run()
    );
  };
  const get = (name: string): Resource => {
    if (!Object.hasOwn(state.resources, name)) {
      if (Object.keys(state.resources).length >= 16 || !/^[a-z][a-z_]{0,47}$/.test(name))
        throw new GitHubAdapterError({ message: 'Unsupported GitHub quota resource' });
      state.resources[name] = { nextAt: 0, samples: [], used: false };
    }
    return state.resources[name];
  };
  const interval = (name: string, now: number) => {
    const samples = get(name).samples.filter((s) => s.reset > now);
    return Math.max(0, ...samples.map((s) => sampleInterval(name, now, s)));
  };
  const due = (names: readonly string[], now: number, cycle = false) =>
    Math.max(
      state.blockedUntil,
      ...names.flatMap((name) => [
        cycle ? get(name).nextAt : 0,
        ...get(name)
          .samples.filter((s) => s.remaining === 0 && s.reset > now)
          .map((s) => s.reset + 1000),
      ])
    );
  // Older records predate explicit usage. Only these resources can be dispatched
  // by this request owner; other bootstrap entries are metadata, not responsibility.
  const cycleResources = () =>
    Object.entries(state.resources)
      .filter(([name, value]) => value.used ?? ['core', 'graphql', 'search'].includes(name))
      .map(([name]) => name);
  const dispatchDelay = (names: readonly string[], mutation: boolean) => {
    const now = clock.now();
    return Math.max(due(names, now), mutation ? state.mutationAt : 0) - now;
  };
  const recordQuotaSample = (response: RateResponse, now: number) => {
    const parsed = sample.safeParse(response);
    if (!response.resource || !parsed.success) return;
    const name = response.resource;
    const current = get(name);
    const observed = parsed.data;
    const previous = current.samples.find((s) => s.reset === observed.reset);
    if (previous) observed.remaining = Math.min(previous.remaining, observed.remaining);
    const otherWindows = current.samples.filter((s) => s.reset > now && s.reset !== observed.reset);
    current.samples = [...otherWindows, observed].slice(-8);
    if (otherWindows.length >= 8)
      state.blockedUntil = Math.max(
        state.blockedUntil,
        Math.max(...otherWindows.map((s) => s.reset))
      );
    return name;
  };
  const recordSecondaryBackoff = (response: RateResponse, now: number) => {
    const after = response.retryAfter;
    if (after === undefined) {
      if (![403, 429].includes(response.status)) return;
      // An exhausted primary window already blocks dispatch until its reset.
      if (response.remaining === 0 && response.reset && response.reset > now) return;
    }
    state.secondaryFailures = Math.min(32, state.secondaryFailures + 1);
    const retry =
      after === undefined
        ? NaN
        : /^\d+(?:\.\d+)?$/.test(after)
          ? now + Number(after) * 1000
          : Date.parse(after);
    const until = Number.isFinite(retry)
      ? retry
      : now + 60_000 * 2 ** Math.min(6, state.secondaryFailures - 1);
    state.blockedUntil = Math.max(state.blockedUntil, until);
  };
  const refundReservationEstimates = (
    reservation: Reservation,
    accounted: ReadonlySet<string>,
    now: number
  ) => {
    // Refund only this reservation's unpaid interval. Expired estimates have
    // already paced traffic and cannot erase a later uncertain operation.
    for (const [name, window] of reservation.charges) {
      if (!accounted.has(name)) continue;
      const refund = Math.max(0, window.end - Math.max(now, window.start));
      const current = get(name);
      current.nextAt = Math.max(now, current.nextAt - refund);
      for (const other of pending) {
        const later = other.charges.get(name);
        if (other !== reservation && later && later.start >= window.end) {
          later.start -= refund;
          later.end -= refund;
        }
      }
    }
  };
  const chargeObservedCost = (name: string, cost: number, now: number) => {
    const current = get(name);
    const at = Math.max(now, current.nextAt);
    // CLI calls may use a different resource than their estimate. A paid
    // response establishes usage; zero-cost bootstrap metadata does not.
    if (cost > 0) current.used = true;
    // Completed costs belong to their observed quota windows. Earlier uncertain
    // reservations and independent secondary backoff keep their own deadlines.
    current.nextAt = Math.max(
      at,
      ...current.samples
        .filter((s) => s.reset > now)
        .map((s) => Math.min(s.reset + 1000, at + sampleInterval(name, now, s) * cost))
    );
  };
  return {
    cycleReady() {
      return due(cycleResources(), clock.now(), true) <= clock.now();
    },
    async waitForCycle(signal: AbortSignal) {
      for (;;) {
        signal.throwIfAborted();
        const delay = due(cycleResources(), clock.now(), true) - clock.now();
        if (delay <= 0) return;
        // In-flight estimates may be refunded while a caller owns the next turn.
        await clock.wait(Math.min(delay, 1000), signal);
      }
    },
    known(names: readonly string[]) {
      return names.every((name) =>
        get(name).samples.some((s) => s.limit > 0 && s.reset > clock.now())
      );
    },
    async wait(names: readonly string[], signal: AbortSignal, mutation = false) {
      for (;;) {
        signal.throwIfAborted();
        const delay = dispatchDelay(names, mutation);
        if (delay <= 0) return;
        await clock.wait(delay, signal);
      }
    },
    dispatchReady: (names: readonly string[], mutation: boolean) =>
      dispatchDelay(names, mutation) <= 0,
    reserve(names: readonly string[], cost: number, mutation = false) {
      const now = clock.now();
      const reservation: Reservation = { at: now, charges: new Map() };
      for (const name of names) {
        const current = get(name);
        current.used = true;
        const start = Math.max(now, current.nextAt);
        const end = start + (interval(name, now) ? interval(name, now) * cost : 60_000);
        reservation.charges.set(name, { start, end });
        current.nextAt = end;
      }
      if (mutation) state.mutationAt = Math.max(now, state.mutationAt) + 1000;
      save();
      pending.add(reservation);
      return reservation;
    },
    complete(
      reservation: Reservation,
      responses: readonly RateResponse[],
      costs: ReadonlyMap<string, number>,
      success: boolean
    ) {
      try {
        const now = clock.now();
        const accounted = new Set<string>();
        for (const response of responses) {
          const name = recordQuotaSample(response, now);
          if (name !== undefined) accounted.add(name);
          recordSecondaryBackoff(response, now);
        }
        if (accounted.size) {
          refundReservationEstimates(reservation, accounted, now);
          for (const name of accounted) chargeObservedCost(name, costs.get(name) ?? 2, now);
        }
        if (success && state.blockedUntil <= now) state.secondaryFailures = 0;
        save();
      } finally {
        // Unaccounted responsibility remains in durable nextAt. It is no longer
        // refundable once this operation has settled, including after restart.
        pending.delete(reservation);
      }
    },
  };
}
