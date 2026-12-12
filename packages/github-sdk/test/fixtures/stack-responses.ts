import type { Stack, StackDetails, StackPullRequestDetails } from '../../src/index.js';
import { hubotRest } from './blocked-by-response.js';

const api = 'https://api.github.com/repos/octo-org/demo';
const repo = { id: 1492350441, name: 'demo', url: api };

const branches = [
  { ref: 'main', sha: '47e671e215dfea4b152696ae53e020bb852cc73f' },
  { ref: 'stack-a', sha: 'b7c04e1bf3ed0080db23660a5ad152884e9be17e' },
  { ref: 'stack-b', sha: '8521b7c7c957dacf50ed888e9263e75905b2bf3d' },
];

function member(position: number): StackPullRequestDetails {
  const number = 11 + position;
  return {
    base: { ...branches[position], repo },
    draft: false,
    head: { ...branches[position + 1], repo },
    html_url: `https://github.com/octo-org/demo/pull/${number}`,
    id: 5789327845 + position,
    merged_at: null,
    node_id: `PR_kwDOA${number}`,
    number,
    state: 'open',
    title: `Layer ${position + 1}`,
    url: `${api}/pulls/${number}`,
    user: hubotRest,
  };
}

/** A stack of pull requests #11 and #12 as GitHub answers the write that made it. */
export const writtenStack: StackDetails = {
  base: { ref: 'main' },
  created_at: '2026-01-01T00:00:27Z',
  id: 5065124,
  node_id: 'PRS_kwDOA15',
  number: 15,
  open: true,
  pull_requests: [member(0), member(1)],
  url: `${api}/stacks/15`,
};

/** A stack as GitHub's list of stacks holds it, which says less of each pull request. */
export function listedStack(number: number): Stack {
  return {
    ...writtenStack,
    id: 5065109 + number,
    node_id: `PRS_kwDOA${number}`,
    number,
    pull_requests: writtenStack.pull_requests.map(({ draft, head, merged_at, number, state }) => ({
      draft,
      head: { ref: head.ref, sha: head.sha },
      merged_at,
      number,
      state,
    })),
    url: `${api}/stacks/${number}`,
  };
}
