import { Context, type Effect } from 'effect';
import type { Unavailable } from '../job/index.js';

export interface CheckEvidence {
  readonly name: string;
  readonly state: 'passed' | 'pending' | 'skipped' | 'failed';
}

export interface PullComparison {
  readonly pr: number;
  readonly url: string;
  readonly branch: string;
  readonly head: string;
  readonly target: string;
  readonly targetHead: string;
  readonly open: boolean;
  readonly sameRepository: boolean;
  readonly checks: readonly CheckEvidence[];
}

export interface RebaseHosting {
  observe(pr: number): Effect.Effect<PullComparison, Unavailable>;
  retarget(pr: number, branch: string): Effect.Effect<void, Unavailable>;
}
export const RebaseHosting = Context.Service<RebaseHosting>('wallpaperdb.factory.RebaseHosting');

export interface ReplayComparison {
  readonly expectedHead: string;
  readonly boundary: string;
  readonly onto: string;
}

export interface RebaseSource {
  remoteHead(branch: string): Effect.Effect<string | undefined, Unavailable>;
  boundary(
    topic: string,
    oldBaseHeads: readonly string[]
  ): Effect.Effect<string | undefined, Unavailable>;
  replay(
    comparison: ReplayComparison
  ): Effect.Effect<{ kind: 'replayed'; head: string } | { kind: 'conflict' }, Unavailable>;
  publish(
    branch: string,
    expected: string,
    head: string
  ): Effect.Effect<'published' | 'lease-rejected', Unavailable>;
}
export const RebaseSource = Context.Service<RebaseSource>('wallpaperdb.factory.RebaseSource');

export function validBranchName(value: string) {
  return (
    value.length <= 255 &&
    /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.') &&
    value.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'))
  );
}
