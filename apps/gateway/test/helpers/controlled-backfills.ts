import { Effect } from 'effect';
import type {
  BackfillRecord,
  BackfillRun,
  BackfillStore,
} from '../../src/capabilities/backfill/index.js';

interface Entry extends BackfillRecord {
  readonly id: string;
  readonly reportedAt: string;
  readonly run: BackfillRun;
}

export class ControlledBackfillStore implements BackfillStore {
  private readonly entries = new Map<string, Entry>();
  constructor(readonly required: readonly string[]) {}

  records(sources: readonly string[]) {
    return Effect.sync(() => {
      const records = new Map<string, BackfillRecord>();
      for (const source of sources) {
        const entry = this.entries.get(source);
        if (entry === undefined) continue;
        const { id: _id, reportedAt: _reportedAt, ...record } = entry;
        records.set(source, record);
      }
      return records;
    });
  }
  claim(source: string, run: Parameters<BackfillStore['claim']>[1]) {
    return Effect.sync(() => {
      const entry = this.entries.get(source);
      if (entry?.run.state === 'running' && entry.reportedAt > run.abandonedBefore) return false;
      this.entries.set(source, {
        ...entry,
        id: run.id,
        reportedAt: run.now,
        run: { state: 'running', startedAt: run.now, pages: 0, facts: 0 },
      });
      return true;
    });
  }
  report(
    source: string,
    { id, now, pages, facts }: Parameters<BackfillStore['report']>[1],
    result?: Parameters<BackfillStore['report']>[2]
  ) {
    return Effect.sync(() => {
      const entry = this.entries.get(source);
      if (entry?.id !== id || entry.run.state !== 'running') return false;
      const run: BackfillRun = {
        ...entry.run,
        pages,
        facts,
        ...(result === undefined
          ? {}
          : { state: result.failure ? 'failed' : 'completed', finishedAt: now, ...result }),
      };
      this.entries.set(source, {
        ...entry,
        reportedAt: now,
        run,
        ...(run.state === 'completed' ? { completedAt: now } : {}),
      });
      return true;
    });
  }
  markCaughtUp(sources: readonly string[], now: string) {
    return Effect.sync(() => {
      for (const source of sources) {
        const entry = this.entries.get(source);
        if (entry?.completedAt !== undefined && entry.caughtUpAt === undefined)
          this.entries.set(source, { ...entry, caughtUpAt: now });
      }
    });
  }
}
