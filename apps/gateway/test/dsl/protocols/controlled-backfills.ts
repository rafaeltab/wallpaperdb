import { Effect } from 'effect';
import {
  type BackfillRecord,
  type BackfillRun,
  type BackfillStore,
  BackfillStoreUnavailable,
} from '../../../src/capabilities/backfill/index.js';

interface Entry extends BackfillRecord {
  readonly id: string;
  readonly reportedAt: string;
  readonly run: BackfillRun;
}

export class ControlledBackfillStore implements BackfillStore {
  private readonly entries = new Map<string, Entry>();
  available = true;
  caughtUp = false;
  constructor(readonly required: readonly string[]) {}

  private access<A>(operation: () => A) {
    return Effect.suspend(() =>
      this.available
        ? Effect.sync(operation)
        : Effect.fail(new BackfillStoreUnavailable({ cause: 'controlled' }))
    );
  }

  records(sources: readonly string[]) {
    return this.access(() => {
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
    return this.access(() => {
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
    return this.access(() => {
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
  markCaughtUp() {
    return this.access(() => {
      this.caughtUp = true;
    });
  }
}
