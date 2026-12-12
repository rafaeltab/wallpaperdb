import type { CommitComparison, PullRequest } from '@wallpaperdb/github-sdk';
import type { BranchState } from './branch-state.js';
import type { WriteRejection, Written } from './contract.js';
import type { PullRequestState } from './pull-request-state.js';

export interface Writes {
  changePullRequestBase(number: number, base: string): Written<PullRequest>;
}

export interface WrittenState {
  readonly pullRequests: PullRequestState;
  readonly branches: BranchState;
  comparison(base: string, head: string): CommitComparison | null;
}

const notFound: WriteRejection = { status: 404, message: 'Not Found', errors: [] };

function invalidBase(message: string): WriteRejection {
  return {
    status: 422,
    message: 'Validation Failed',
    errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid', message, value: null }],
  };
}

export function createWrites({ pullRequests, branches, comparison }: WrittenState): Writes {
  function baseRefusal({ state, headRefName }: PullRequest, base: string): string | null {
    if (state !== 'OPEN') return 'Cannot change the base branch of a closed pull request.';
    if (branches.tip(base) === null) return `Proposed base branch '${base}' was not found`;
    if (comparison(base, headRefName)?.ahead_by === 0) {
      return `There are no new commits between base branch '${base}' and head branch '${headRefName}'`;
    }
    return null;
  }

  return {
    changePullRequestBase(number, base) {
      const pullRequest = pullRequests.read(number);
      if (!pullRequest) return { rejection: notFound };
      const refusal = baseRefusal(pullRequest, base);
      if (refusal !== null) return { rejection: invalidBase(refusal) };
      return { value: pullRequests.retarget(number, base) };
    },
  };
}
