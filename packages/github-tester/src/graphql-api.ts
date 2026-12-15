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
import type {
  BranchRef,
  GraphqlErrorDetail,
  Issue,
  ListedProjectItem,
  PullRequest,
} from '@wallpaperdb/github-sdk';
import type {
  Admission,
  GitHubSimulation,
  OperationName,
  ProjectItemFilter,
  RequestOutcome,
} from './contract.js';
import { schema } from './graphql-schema.js';
import {
  matchingPullRequests,
  missingCheckedPullRequestMessage,
  missingCheckMessage,
  missingIssueMessage,
  missingPullRequestMessage,
  queryCost,
  selectionCost,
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
  /** Scripted errors are reported beside the data, after any the query itself caused. */
  execute(query: SupportedQuery, answered: Answered): unknown;
}

type Answered = Extract<RequestOutcome, { kind: 'answered' }>;

interface GraphqlRequest {
  readonly query: string;
  readonly variables?: Record<string, unknown>;
}

/** Query names the SDK sends, mapped to the SDK operation they serve. */
const supportedQueries: ReadonlyMap<string, OperationName> = new Map([
  ['ReadRepository', 'readRepository'],
  ['CheckIssueAccess', 'checkIssueAccess'],
  ['CheckPullRequestAccess', 'checkPullRequestAccess'],
  ['CheckProjectAccess', 'checkProjectAccess'],
  ['ReadIssue', 'readIssue'],
  ['ReadIssues', 'readIssues'],
  ['ListIssues', 'listIssues'],
  ['ReadPullRequest', 'readPullRequest'],
  ['ReadPullRequests', 'readPullRequests'],
  ['ListPullRequests', 'listPullRequests'],
  ['SelectPullRequests', 'selectPullRequests'],
  ['ReadIssuesAndPullRequests', 'readIssuesAndPullRequests'],
  ['SelectIssuesAndPullRequests', 'selectIssuesAndPullRequests'],
  ['ReadBranchRef', 'readBranchRef'],
  ['ReadCheckRequirements', 'readCheckRequirements'],
  ['ReadProject', 'readProject'],
  ['ListProjectItems', 'listProjectItems'],
  ['ReadProjectIndex', 'readProjectIndex'],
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
function costOf(
  operation: OperationName,
  document: DocumentNode,
  variables: Record<string, unknown> = {}
) {
  const named = (name: RegExp) => Object.keys(variables).filter((key) => name.test(key)).length;
  const first = Number(variables.first);
  if (operation === 'listIssues') return queryCost({ issues: first, lists: 1 });
  if (operation === 'listPullRequests') return queryCost({ pullRequests: first, lists: 1 });
  if (operation === 'selectPullRequests') {
    const fields = fragmentFields(document, 'PullRequestFields');
    return selectionCost({ pullRequests: { count: first, fields }, lists: 1 });
  }
  const items = { issues: named(/^issue\d+$/), pullRequests: named(/^pullRequest\d+$/) };
  if (operation !== 'selectIssuesAndPullRequests') return queryCost(items);
  return selectionCost({
    issues: { count: items.issues, fields: fragmentFields(document, 'IssueFields') },
    pullRequests: {
      count: items.pullRequests,
      fields: fragmentFields(document, 'PullRequestFields'),
    },
  });
}

/** The names a fragment of the document gives the fields it selects. */
function fragmentFields(document: DocumentNode, name: string): readonly string[] {
  const fragment = document.definitions.find(
    (definition) => definition.kind === Kind.FRAGMENT_DEFINITION && definition.name.value === name
  );
  if (fragment?.kind !== Kind.FRAGMENT_DEFINITION) return [];
  return fragment.selectionSet.selections.flatMap((selected) =>
    selected.kind === Kind.FIELD ? [(selected.alias ?? selected.name).value] : []
  );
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
      hasPreviousPage: start > 0,
      endCursor: nodes.length > 0 ? cursorOf(end) : null,
    },
    totalCount: entries.length,
  };
}

type Page = { readonly first: number };

type PageFromEitherEnd = Page | { readonly last: number };

function endOrStart<Node>(entries: readonly Node[], page: PageFromEitherEnd) {
  return 'last' in page
    ? connection(entries, page.last, Math.max(0, entries.length - page.last))
    : connection(entries, page.first);
}

function listPage<Listed extends ReturnType<typeof connection>>(
  page: Listed,
  { claimsMoreResults }: Answered
): Listed {
  return claimsMoreResults
    ? { ...page, pageInfo: { ...page.pageInfo, hasNextPage: true, endCursor: null } }
    : page;
}

interface IssuePage extends Page {
  readonly after?: string | null;
  readonly states?: readonly Issue['state'][] | null;
}

type IssueProjectItem = Issue['projectItems'][number];

function issueProjectItemNode(item: IssueProjectItem) {
  return {
    ...item,
    fieldValueByName: ({ name }: { name: string }) => item.fieldValues[name] ?? null,
  };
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
    projectItems: ({ first }: Page) =>
      connection(issue.projectItems.map(issueProjectItemNode), first),
    timelineItems: ({ first }: Page) => connection(issue.timelineItems, first),
  };
}

interface PullRequestPage extends Page {
  readonly after?: string | null;
  readonly states?: readonly PullRequest['state'][] | null;
  readonly headRefName?: string | null;
  readonly baseRefName?: string | null;
  readonly orderBy?: { readonly direction: 'ASC' | 'DESC' } | null;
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
    timelineItems: (page: PageFromEitherEnd) => endOrStart(pullRequest.timelineItems, page),
  };
}

interface ItemPage extends Partial<ProjectItemFilter> {
  readonly first?: number | null;
  readonly after?: string | null;
}

function projectItemNode(item: ListedProjectItem) {
  return { ...item, fieldValues: ({ first }: Page) => connection(item.fieldValues, first) };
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
  const { owner, repository, project } = simulation.target;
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

  function issues({ first, after = null, states = null }: IssuePage, answered: Answered) {
    const listed = simulation.issues().filter(({ state }) => states?.includes(state) ?? true);
    const page = listPage(connection(listed, first, startOf(after, 'issue')), answered);
    return { ...page, nodes: page.nodes.map(issueNode) };
  }

  function pullRequest({ number }: { number: number }) {
    const found = simulation.pullRequest(number);
    if (found) return pullRequestNode(found);
    throw notFound(missingPullRequestMessage(number));
  }

  function pullRequests(
    {
      first,
      after = null,
      states = null,
      headRefName = null,
      baseRefName = null,
      orderBy = null,
    }: PullRequestPage,
    answered: Answered
  ) {
    const matching = matchingPullRequests(simulation.pullRequests(), {
      states,
      head: headRefName,
      base: baseRefName,
    });
    const listed = orderBy?.direction === 'DESC' ? [...matching].reverse() : matching;
    const page = listPage(connection(listed, first, startOf(after, 'pull request')), answered);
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

  /** The SDK asks for the Project's item count without a page, and for its items with one. */
  function projectItems(
    { first, after = null, query = null, archivedStates = null }: ItemPage,
    answered: Answered
  ) {
    const listed = simulation.projectItems({ query, archivedStates });
    if (first == null) return connection(listed, 0);
    const page = listPage(connection(listed, first, startOf(after, 'Project item')), answered);
    return { ...page, nodes: page.nodes.map(projectItemNode) };
  }

  function missingProject({ number }: { number: number }): never {
    throw notFound(`Could not resolve to a ProjectV2 with the number ${number}.`);
  }

  function projectV2({ number }: { number: number }) {
    if (number !== project.number) return missingProject({ number });
    const read = simulation.project();
    return {
      ...read,
      fields: ({ first }: Page) => connection(read.fields, first),
      items: projectItems,
    };
  }

  function repositoryOwner({ login }: { login: string }) {
    if (same(login, project.owner)) return { __typename: 'User', projectV2 };
    return same(login, owner) ? { __typename: 'User', projectV2: missingProject } : null;
  }

  function resolvers(admission: Admission) {
    return {
      node,
      repositoryOwner,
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
    return { document, operation, variables, cost: costOf(operation, document, variables) };
  }

  return {
    read,
    execute({ document, variables }, answered) {
      const { data, errors = [] } = executeSync({
        schema,
        document,
        rootValue: resolvers(answered.admission),
        contextValue: answered,
        variableValues: variables,
      });
      const reported = [...errors.map(formatError), ...answered.graphqlErrors.map(scriptedError)];
      return reported.length > 0 ? { data, errors: reported } : { data };
    },
  };
}
