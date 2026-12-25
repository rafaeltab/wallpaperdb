import { Effect } from 'effect';
import type {
  PictureImport,
  PictureImportCursor,
  PictureImportStore,
} from '../../src/capabilities/picture-imports/index.js';

export function controlledImportStore() {
  const jobs = new Map<
    string,
    {
      status: 'pending' | 'retrying' | 'complete';
      attempts: number;
      nextAttemptAt: number;
      leaseUntil: number;
      lease: number;
    }
  >();
  const isDue = (profileId: string, now: Date) => {
    const job = jobs.get(profileId);
    return (
      !!job &&
      job.status !== 'complete' &&
      job.nextAttemptAt <= now.getTime() &&
      job.leaseUntil <= now.getTime()
    );
  };
  const leased = ({ profileId, leaseToken }: PictureImport) => {
    const job = jobs.get(profileId);
    return job && job.leaseUntil > 0 && String(job.lease) === leaseToken ? job : undefined;
  };
  const order = (a: PictureImportCursor, b: PictureImportCursor) =>
    a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() ||
    (a.profileId < b.profileId ? -1 : Number(a.profileId > b.profileId));
  const store: PictureImportStore = {
    due: (now, cursor) =>
      Effect.sync(() =>
        [...jobs]
          .filter(([profileId]) => isDue(profileId, now))
          .map(([profileId, job]) => ({ profileId, nextAttemptAt: new Date(job.nextAttemptAt) }))
          .filter((job) => !cursor || order(job, cursor) > 0)
          .sort(order)
          .slice(0, 100)
      ),
    claim: (profileId, now, leaseDurationMs) =>
      Effect.sync(() => {
        const job = jobs.get(profileId);
        if (!job || !isDue(profileId, now)) return null;
        job.lease++;
        job.leaseUntil = now.getTime() + leaseDurationMs;
        return {
          profileId,
          sourceUrl: `https://img.clerk.com/${profileId}`,
          leaseToken: String(job.lease),
          attempts: job.attempts++,
        };
      }),
    reschedule: (claim, { at, attempts, retrying }) =>
      Effect.sync(() => {
        const job = leased(claim);
        if (!job) return;
        job.attempts = attempts;
        job.nextAttemptAt = at.getTime();
        job.leaseUntil = 0;
        if (retrying) job.status = 'retrying';
      }),
    end: (claim) =>
      Effect.sync(() => {
        const job = leased(claim);
        if (!job) return;
        job.status = 'complete';
        job.leaseUntil = 0;
      }),
  };
  return {
    store,
    job: (profileId: string) => {
      const job = jobs.get(profileId);
      if (!job) throw new Error(`No import for ${profileId}`);
      return job;
    },
    add: (profileId: string, at: Date) =>
      jobs.set(profileId, {
        status: 'pending',
        attempts: 0,
        nextAttemptAt: at.getTime(),
        leaseUntil: 0,
        lease: 0,
      }),
  };
}
