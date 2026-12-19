import {
  type DocumentNode,
  executeSync,
  GraphQLError,
  type GraphQLFormattedError,
  Kind,
  type OperationDefinitionNode,
  parse,
  validate,
} from 'graphql';
import type { BranchRef, GraphqlErrorDetail, Issue, PullRequest } from '@wallpaperdb/github-sdk';
import type { Admission, GitHubSimulation, OperationName } from './contract.js';
import { schema } from './graphql-schema.js';
import {
  matchingPullRequests,
  missingCheckedPullRequestMessage,
  missingCheckMessage,
  missingIssueMessage,
  missingPullRequestMessage,
  queryCost,
} from './reads.js';

export interface SupportedQuery {
  readonly document: DocumentNode;
  readonly operation: OperationName;
  readonly variables: Record<string, unknown> | undefined;
  /** What GitHub charges for the query. */
  readonly cost: number;
}

export interface GraphqlApi {
  /** Throws for a request the tester does not support. */
  read(text: string): SupportedQuery;
  /** `scripted` errors are reported beside the data, after any the query itself caused. */
  execute(
    query: SupportedQuery,
    admission: Admission,
    scripted: readonly GraphqlErrorDetail[]
  ): unknown;
}

interface GraphqlRequest {
  readonly query: string;
  readonly variables?: Record<string, unknown>;
}

/** Query names the SDK sends, mapped to the SDK operation they serve. */
const supportedQueries: ReadonlyMap<string, OperationName> = new Map([
  ['ReadRepository', 'readRepository'],
  ['ReadIssue', 'readIssue'],
  ['ReadIssues', 'readIssues'],
  ['ListIssues', 'listIssues'],
  ['ReadPullRequest', 'readPullRequest'],
  ['ReadPullRequests', 'readPullRequests'],
  ['ListPullRequests', 'listPullRequests'],
  ['ReadIssuesAndPullRequests', 'readIssuesAndPullRequests'],
  ['ReadBranchRef', 'readBranchRef'],
  ['ReadCheckRequirements', 'readCheckRequirements'],
]);

function isGraphqlRequest(body: object): body is GraphqlRequest {
  return 'query' in body && typeof body.query === 'string';
}

function readRequest(text: string): GraphqlRequest | null {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body !== 'object' || body === null) return null;
    return isGraphqlRequest(body) ? body : null;
  } catch {
    return null;
  }
}

function parseDocument(query: string): DocumentNode | null {
  try {
    return parse(query);
  } catch {
    return null;
  }
}

function operationsOf(document: DocumentNode): OperationDefinitionNode[] {
  return document.definitions.filter((definition) => definition.kind === Kind.OPERATION_DEFINITION);
}

function supportedOperation(operations: readonly OperationDefinitionNode[]) {
  const [operation, ...others] = operations;
  if (!operation || others.length > 0 || operation.operation !== 'query') return undefined;
  return supportedQueries.get(operation.name?.value ?? '');
}

/**
 * A query costs by how many issues and pull requests it asks for. The SDK names each item of a
 * batched read in a variable of its own, and the size of a page of a list in `first`.
 */
function costOf(operation: OperationName, variables: Record<string, unknown> = {}) {
  const named = (name: RegExp) => Object.keys(variables).filter((key) => name.test(key)).length;
  const first = Number(variables.first);
  if (operation === 'listIssues') return queryCost({ issues: first, lists: 1 });
  if (operation === 'listPullRequests') return queryCost({ pullRequests: first, lists: 1 });
  return queryCost({ issues: named(/^issue\d+$/), pullRequests: named(/^pullRequest\d+$/) });
}

const describeOperation = (operation: OperationDefinitionNode) =>
  `${operation.operation} ${operation.name?.value ?? '<anonymous>'}`;

/** GitHub reports the error class beside the message instead of under `extensions`. */
function formatError(error: GraphQLError): GraphQLFormattedError & { type?: unknown } {
  const { extensions, ...formatted } = error.toJSON();
  return extensions?.type === undefined ? formatted : { type: extensions.type, ...formatted };
}

function scriptedError({ type, message, path }: GraphqlErrorDetail) {
  return { ...(type === null ? {} : { type }), ...(path === null ? {} : { path }), message };
}

const notFound = (message: string) =>
  new GraphQLError(message, { extensions: { type: 'NOT_FOUND' } });

const cursorOf = (position: number) => Buffer.from(`cursor:${position}`).toString('base64');

/** `null` for a cursor GitHub did not hand out. */
function positionOf(cursor: string): number | null {
  const [, position] = /^cursor:(\d+)$/.exec(Buffer.from(cursor, 'base64').toString()) ?? [];
  return position === undefined ? null : Number(position);
}

/** The `first` entries of a list from `start`, as the connection GitHub serves them in. */
function connection<Node>(entries: readonly Node[], first: number, start = 0) {
  const nodes = entries.slice(start, start + first);
  const end = start + nodes.length;
  return {
    nodes,
    pageInfo: {
      hasNextPage: end < entries.length,
      endCursor: nodes.length > 0 ? cursorOf(end) : null,
    },
    totalCount: entries.length,
  };
}

type Page = { readonly first: number };

interface IssuePage extends Page {
  readonly after: string | null;
  readonly states: readonly Issue['state'][] | null;
}

/** An issue with each of its lists served as a connection. */
function issueNode(issue: Issue) {
  return {
    ...issue,
    assignees: ({ first }: Page) => connection(issue.assignees, first),
    blockedBy: ({ first }: Page) => connection(issue.blockedBy, first),
    closedByPullRequestsReferences: ({ first }: Page) =>
      connection(issue.closedByPullRequestsReferences, first),
    labels: ({ first }: Page) => connection(issue.labels, first),
    projectItems: ({ first }: Page) => connection(issue.projectItems, first),
    timelineItems: ({ first }: Page) => connection(issue.timelineItems, first),
  };
}

interface PullRequestPage extends Page {
  readonly after: string | null;
  readonly states: readonly PullRequest['state'][] | null;
  readonly headRefName: string | null;
  readonly baseRefName: string | null;
}

function pullRequestNode(pullRequest: PullRequest) {
  const rollup = pullRequest.statusCheckRollup;
  return {
    ...pullRequest,
    closingIssuesReferences: ({ first }: Page) =>
      connection(pullRequest.closingIssuesReferences, first),
    labels: ({ first }: Page) => connection(pullRequest.labels, first),
    reviewRequests: ({ first }: Page) => connection(pullRequest.reviewRequests, first),
    reviews: ({ first }: Page) => connection(pullRequest.reviews, first),
    statusCheckRollup: rollup && {
      ...rollup,
      contexts: ({ first }: Page) => connection(rollup.contexts, first),
    },
    timelineItems: ({ first }: Page) => connection(pullRequest.timelineItems, first),
  };
}

/** A branch ref with the parents of its commit served as a connection. */
function refNode(ref: BranchRef) {
  const { target } = ref;
  return {
    ...ref,
    target: target && {
      ...target,
      parents: ({ first }: Page) => connection(target.parents, first),
    },
  };
}

/** GitHub names a branch `refs/heads/` followed by its name. */
const branchPrefix = 'refs/heads/';

export function createGraphqlApi(simulation: GitHubSimulation): GraphqlApi {
  const { owner, repository } = simulation.target;
  const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

  function issue({ number }: { number: number }) {
    const found = simulation.issue(number);
    if (found) return issueNode(found);
    throw notFound(missingIssueMessage(number));
  }

  function startOf(after: string | null, list: string): number {
    const start = after === null ? 0 : positionOf(after);
    if (start === null) throw simulation.unsupported(`the ${list} list cursor ${after}`);
    return start;
  }

  function issues({ first, after, states }: IssuePage) {
    const listed = simulation.issues().filter(({ state }) => states?.includes(state) ?? true);
    const page = connection(listed, first, startOf(after, 'issue'));
    return { ...page, nodes: page.nodes.map(issueNode) };
  }

  function pullRequest({ number }: { number: number }) {
    const found = simulation.pullRequest(number);
    if (found) return pullRequestNode(found);
    throw notFound(missingPullRequestMessage(number));
  }

  function pullRequests({ first, after, states, headRefName, baseRefName }: PullRequestPage) {
    const listed = matchingPullRequests(simulation.pullRequests(), {
      states,
      head: headRefName,
      base: baseRefName,
    });
    const page = connection(listed, first, startOf(after, 'pull request'));
    return { ...page, nodes: page.nodes.map(pullRequestNode) };
  }

  function ref({ qualifiedName }: { qualifiedName: string }) {
    if (!qualifiedName.startsWith(branchPrefix)) {
      throw simulation.unsupported(`the ref ${qualifiedName}, which is not a branch`);
    }
    const found = simulation.branchRef(qualifiedName.slice(branchPrefix.length));
    return found && refNode(found);
  }

  function node({ id }: { id: string }) {
    const check = simulation.check(id);
    if (!check) throw notFound(missingCheckMessage(id));
    return {
      __typename: check.__typename,
      isRequired({ pullRequestNumber }: { pullRequestNumber: number }) {
        const required = simulation.requiredChecks(pullRequestNumber);
        if (required) return required.has(check.name);
        throw notFound(missingCheckedPullRequestMessage(pullRequestNumber));
      },
    };
  }

  function resolvers(admission: Admission) {
    return {
      node,
      repository(target: { owner: string; name: string }) {
        if (same(target.owner, owner) && same(target.name, repository)) {
          return { ...simulation.repository(), issue, issues, pullRequest, pullRequests, ref };
        }
        throw notFound(
          `Could not resolve to a Repository with the name '${target.owner}/${target.name}'.`
        );
      },
      rateLimit: () => ({ cost: admission.graphqlCost }),
    };
  }

  function read(text: string): SupportedQuery {
    const request = readRequest(text);
    const document = request && parseDocument(request.query);
    if (!document) throw simulation.unsupported('a GraphQL request without a valid document');
    const operations = operationsOf(document);
    const operation = supportedOperation(operations);
    if (!operation) {
      const described = operations.map(describeOperation).join(', ');
      throw simulation.unsupported(`the GraphQL request (${described})`);
    }
    const [invalid] = validate(schema, document);
    if (invalid) throw simulation.unsupported(`the GraphQL selection (${invalid.message})`);
    const { variables } = request;
    return { document, operation, variables, cost: costOf(operation, variables) };
  }

  return {
    read,
    execute({ document, variables }, admission, scripted) {
      const { data, errors = [] } = executeSync({
        schema,
        document,
        rootValue: resolvers(admission),
        variableValues: variables,
      });
      const reported = [...errors.map(formatError), ...scripted.map(scriptedError)];
      return reported.length > 0 ? { data, errors: reported } : { data };
    },
  };
}
