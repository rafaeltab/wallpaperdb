import type {
  PullRequest,
  Stack,
  StackDetails,
  StackPullRequest,
  StackPullRequestDetails,
} from '@wallpaperdb/github-sdk';
import type { GitHubSimulation, SimulatedStack, Written } from './contract.js';
import type { RestAnswer, RestRequest } from './rest-api.js';
import { restRepositoryUrl, restUser } from './rest-issues.js';
import { notFoundAt, pageOf, rejectedAt } from './rest-pages.js';

/** GitHub addresses a repository by name, and by number in the pages it announces. */
const stacksPath = /^\/(?:repos\/([^/]+)\/([^/]+)|repositories\/(\d+))\/stacks(?:\/(\d+)\/add)?$/;

const documented = (section: string) => `https://docs.github.com/rest/pulls/stacks#${section}`;
const documentation = {
  list: documented('list-pull-request-stacks'),
  create: documented('create-a-pull-request-stack'),
  add: documented('add-pull-requests-to-a-pull-request-stack'),
};

function stackFields(
  simulation: GitHubSimulation,
  { number, createdAt, pullRequests }: SimulatedStack
) {
  return {
    base: { ref: pullRequests[0].baseRefName },
    created_at: createdAt,
    id: 1000 + number,
    node_id: `PRS_${number}`,
    number,
    open: pullRequests.some(({ state }) => state === 'OPEN'),
    url: `${restRepositoryUrl(simulation)}/stacks/${number}`,
  };
}

function listedMember(pullRequest: PullRequest): StackPullRequest {
  return {
    draft: pullRequest.isDraft,
    head: { ref: pullRequest.headRefName, sha: pullRequest.headRefOid },
    merged_at: pullRequest.mergedAt,
    number: pullRequest.number,
    state: pullRequest.state === 'OPEN' ? 'open' : 'closed',
  };
}

/** The stack as GitHub's list of stacks holds it. */
export function restStack(simulation: GitHubSimulation, stack: SimulatedStack): Stack {
  return {
    ...stackFields(simulation, stack),
    pull_requests: stack.pullRequests.map(listedMember),
  };
}

/** The stack as GitHub answers a write of it. */
export function restStackDetails(
  simulation: GitHubSimulation,
  stack: SimulatedStack
): StackDetails {
  const url = restRepositoryUrl(simulation);
  const { databaseId, name } = simulation.repository();
  const repo = { id: databaseId ?? 0, name, url };
  const member = (pullRequest: PullRequest): StackPullRequestDetails => ({
    ...listedMember(pullRequest),
    base: { ref: pullRequest.baseRefName, repo, sha: pullRequest.baseRefOid },
    head: { ref: pullRequest.headRefName, repo, sha: pullRequest.headRefOid },
    html_url: pullRequest.url,
    id: Number(pullRequest.fullDatabaseId),
    node_id: pullRequest.id,
    title: pullRequest.title,
    url: `${url}/pulls/${pullRequest.number}`,
    user: pullRequest.author && restUser(pullRequest.author),
  });
  return { ...stackFields(simulation, stack), pull_requests: stack.pullRequests.map(member) };
}

export function createStackApi(
  simulation: GitHubSimulation
): (method: string, url: URL, body: string) => RestRequest | null {
  function requestedPullRequests(body: string): readonly number[] {
    const written: unknown = JSON.parse(body);
    const fields = typeof written === 'object' && written !== null ? Object.entries(written) : [];
    const [[field, numbers] = []] = fields;
    if (
      fields.length === 1 &&
      field === 'pull_requests' &&
      Array.isArray(numbers) &&
      numbers.every((number) => typeof number === 'number')
    ) {
      return numbers;
    }
    throw simulation.unsupported('a stack written from anything but pull request numbers');
  }

  function listed(pullRequest: number, url: URL): RestAnswer {
    const stacks = simulation.stacksOf(pullRequest);
    const { databaseId } = simulation.repository();
    const list = `${url.origin}/repositories/${databaseId}/stacks?pull_request=${pullRequest}`;
    const { slice, link } = pageOf(url, list, stacks.length);
    return {
      headers: link === undefined ? {} : { link },
      body: slice(stacks).map((stack) => restStack(simulation, stack)),
    };
  }

  function answered(written: Written<SimulatedStack>, section: 'create' | 'add'): RestAnswer {
    if ('rejection' in written) return rejectedAt(documentation[section], written.rejection);
    const body = restStackDetails(simulation, written.value);
    return section === 'create' ? { status: 201, headers: { location: body.url }, body } : { body };
  }

  return (method, url, body) => {
    const [whole, owner, name, id, extended] = stacksPath.exec(url.pathname) ?? [];
    if (whole === undefined) return null;
    const known = () =>
      id === undefined
        ? `${owner}/${name}`.toLowerCase() === simulation.repository().nameWithOwner.toLowerCase()
        : Number(id) === simulation.repository().databaseId;
    if (method === 'GET' && extended === undefined) {
      const pullRequest = Number(url.searchParams.get('pull_request') ?? Number.NaN);
      if (!Number.isInteger(pullRequest)) {
        throw simulation.unsupported(
          'the stacks of a repository without the pull request they hold'
        );
      }
      return {
        operation: 'readPullRequestStacks',
        answer: () => (known() ? listed(pullRequest, url) : notFoundAt(documentation.list)),
      };
    }
    if (method !== 'POST') return null;
    const pullRequests = requestedPullRequests(body);
    if (extended === undefined) {
      return {
        operation: 'createStack',
        answer: () =>
          known()
            ? answered(simulation.createStack(pullRequests), 'create')
            : notFoundAt(documentation.create),
      };
    }
    return {
      operation: 'addPullRequestsToStack',
      answer: () =>
        known()
          ? answered(simulation.addPullRequestsToStack(Number(extended), pullRequests), 'add')
          : notFoundAt(documentation.add),
    };
  };
}
