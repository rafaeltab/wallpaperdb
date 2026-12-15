import type { BranchRef, CommitComparison, CommitRelation, GitHub } from '@wallpaperdb/github-sdk';
import type { GitHubSimulation } from './contract.js';
import {
  incompleteComparison,
  commitRelation,
  missingBranchMessage,
  named,
  servedComparison,
} from './commit-reads.js';
import type { Answer, Reading } from './sdk-answers.js';

type CommitOperations = Pick<GitHub, 'compareCommits' | 'readCommitRelation' | 'readBranchRef'>;

/** The SDK's commit and ref operations, answered from the model as the SDK reports GitHub's answers. */
export function commitOperations(simulation: GitHubSimulation, answer: Answer): CommitOperations {
  return {
    async compareCommits(base, head, options = {}) {
      const [from, to] = [named(base, 'A base'), named(head, 'A head')];
      return answer('compareCommits', options, (): Reading<CommitComparison> => {
        const comparison = simulation.comparison(from, to);
        if (!comparison) {
          return { failure: { kind: 'not-found', status: 404, message: 'Not Found' } };
        }
        const served = servedComparison(comparison);
        const failure = incompleteComparison(served);
        return failure ? { failure } : { value: served };
      });
    },

    async readCommitRelation(base, head, options = {}) {
      const [from, to] = [named(base, 'A base'), named(head, 'A head')];
      return answer('readCommitRelation', options, (): Reading<CommitRelation> => {
        const comparison = simulation.comparison(from, to);
        return comparison
          ? { value: commitRelation(comparison) }
          : { failure: { kind: 'not-found', status: 404, message: 'Not Found' } };
      });
    },

    async readBranchRef(name, options = {}) {
      const wanted = named(name, 'A branch name');
      return answer('readBranchRef', options, (): Reading<BranchRef> => {
        const ref = simulation.branchRef(wanted);
        if (ref) return { value: ref };
        return {
          failure: { kind: 'not-found', status: 200, message: missingBranchMessage(wanted) },
        };
      });
    },
  };
}
