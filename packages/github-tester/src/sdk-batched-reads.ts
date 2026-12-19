import type {
  FieldSelection,
  GitHub,
  GitHubResult,
  GraphqlErrorDetail,
  Issue,
  IssueAndPullRequestLookups,
  IssueLookup,
  IssueReadOptions,
  ItemRead,
  PullRequest,
  PullRequestLookup,
  RequestedReviewer,
  SelectedIssuesAndPullRequests,
  SelectedPullRequest,
  StatusCheckRollup,
  User,
} from '@wallpaperdb/github-sdk';
import type { GitHubSimulation, OperationName } from './contract.js';
import {
  incompleteItem,
  incompleteReads,
  issueAndPullRequestNumbers,
  issueNumbers,
  missingIssueMessage,
  missingPullRequestMessage,
  pullRequestNumbers,
  queryCost,
  selectionCost,
  type Wanted,
  withProjectFields,
} from './reads.js';
import type { Answer, Reading } from './sdk-answers.js';

type BatchedReads = Pick<
  GitHub,
  'readIssues' | 'readPullRequests' | 'readIssuesAndPullRequests' | 'selectIssuesAndPullRequests'
>;

/**
 * GitHub's error for an item the repository does not have. It names the field that asked for the
 * item and where the SDK's document selects it: the third line, or three lines further for each
 * item the read asks for before it.
 */
function missing(message: string, field: string, position: number): GraphqlErrorDetail {
  return {
    type: 'NOT_FOUND',
    message,
    path: ['repository', field],
    locations: [{ line: 3 + 3 * position, column: 5 }],
    extensions: null,
  };
}

/** The SDK reads an item a read of many does not find from the data, not from its error. */
function reportsMissingItem({ type, path }: GraphqlErrorDetail): boolean {
  return (
    type === 'NOT_FOUND' &&
    path?.length === 2 &&
    path[0] === 'repository' &&
    /^(issue|pullRequest)\d+$/.test(String(path[1]))
  );
}

function missingItems(
  issues: readonly IssueLookup[],
  pullRequests: readonly PullRequestLookup[]
): readonly GraphqlErrorDetail[] {
  return [
    ...issues.flatMap(({ number, issue }, index) =>
      issue ? [] : [missing(missingIssueMessage(number), `issue${index}`, index)]
    ),
    ...pullRequests.flatMap(({ number, pullRequest }, index) =>
      pullRequest
        ? []
        : [missing(missingPullRequestMessage(number), `pullRequest${index}`, issues.length + index)]
    ),
  ];
}

function selectedReviewer(
  reviewer: RequestedReviewer | null
): SelectedPullRequest['reviewRequests'][number]['requestedReviewer'] {
  if (reviewer === null || isUserReviewer(reviewer)) return reviewer;
  return { __typename: reviewer.__typename };
}

const commitId = (commit: { readonly oid: string } | null) => commit && { oid: commit.oid };

function selectedCheck(
  check: StatusCheckRollup['contexts'][number]
): NonNullable<SelectedPullRequest['statusCheckRollup']>['contexts'][number] {
  if (check.__typename === 'CheckRun') {
    const { __typename, completedAt, conclusion, detailsUrl, id, name, startedAt, status } = check;
    return { __typename, completedAt, conclusion, detailsUrl, id, name, startedAt, status };
  }
  const { __typename, context, id, state, targetUrl } = check;
  return { __typename, context, id, state, targetUrl };
}

/** A pull request with the parts the SDK reads less of when it reads chosen fields. */
function selectedPullRequest(pullRequest: PullRequest): SelectedPullRequest {
  const rollup = pullRequest.statusCheckRollup;
  return {
    ...pullRequest,
    reviewRequests: pullRequest.reviewRequests.map(({ requestedReviewer }) => ({
      requestedReviewer: selectedReviewer(requestedReviewer),
    })),
    reviews: pullRequest.reviews.map(({ author, commit, state, submittedAt }) => ({
      author,
      commit: commitId(commit),
      state,
      submittedAt,
    })),
    statusCheckRollup: rollup && {
      commit: commitId(rollup.commit),
      contexts: rollup.contexts.map(selectedCheck),
      state: rollup.state,
    },
  };
}

function itemRead<Item extends object, Field extends keyof Item & string>(
  kind: 'issue' | 'pullRequest',
  number: number,
  item: Item | null,
  fields: readonly Field[]
): ItemRead<Pick<Item, Field>> {
  if (item === null) {
    const subject = kind === 'issue' ? 'issue' : 'pull request';
    const message = `The repository has no ${subject} ${number}.`;
    return { number, ok: false, failure: { kind: 'not-found', status: 200, message } };
  }
  const failure = incompleteItem(kind, item, fields);
  if (failure) return { number, ok: false, failure };
  const picked = Object.fromEntries(fields.map((field) => [field, item[field]]));
  // biome-ignore lint/plugin/noTypeAssertion: Object.fromEntries returns a string-keyed record rather than the picked field names
  return { number, ok: true, item: picked as Pick<Item, Field> };
}

function chosen<Field extends string>(
  selection: FieldSelection<Field> | undefined,
  subject: string
): FieldSelection<Field> {
  const { numbers, fields } = selection ?? { numbers: [], fields: [] };
  if (numbers.length > 0 && fields.length === 0) {
    throw new RangeError(`Selecting ${subject} needs at least one field.`);
  }
  return { numbers, fields };
}

export function batchedReads(simulation: GitHubSimulation, answer: Answer): BatchedReads {
  function found(
    wanted: Wanted,
    projectFields: readonly string[] | undefined
  ): Reading<IssueAndPullRequestLookups> {
    const issues = wanted.issues.map((number) => {
      const issue = simulation.issue(number);
      return { number, issue: issue && withProjectFields(issue, projectFields) };
    });
    const pullRequests = wanted.pullRequests.map((number) => ({
      number,
      pullRequest: simulation.pullRequest(number),
    }));
    const failure = incompleteReads([
      ...issues.map(({ issue }, index) => ({ issue, path: `repository.issue${index}` })),
      ...pullRequests.map(({ pullRequest }, index) => ({
        pullRequest,
        path: `repository.pullRequest${index}`,
      })),
    ]);
    const errors = missingItems(issues, pullRequests);
    return {
      ...(failure ? { failure } : { value: { issues, pullRequests } }),
      errors,
      expects: reportsMissingItem,
    };
  }

  function read(
    operation: OperationName,
    wanted: Wanted,
    { projectFields, ...options }: IssueReadOptions
  ): Promise<GitHubResult<IssueAndPullRequestLookups>> {
    const cost = queryCost({
      issues: wanted.issues.length,
      pullRequests: wanted.pullRequests.length,
    });
    return answer(operation, options, () => found(wanted, projectFields), cost);
  }

  return {
    async readIssues(numbers, options = {}) {
      const wanted = { issues: issueNumbers(numbers), pullRequests: [] };
      const lookups = await read('readIssues', wanted, options);
      return lookups.ok ? { ...lookups, value: lookups.value.issues } : lookups;
    },

    async readPullRequests(numbers, options = {}) {
      const wanted = { issues: [], pullRequests: pullRequestNumbers(numbers) };
      const lookups = await read('readPullRequests', wanted, options);
      return lookups.ok ? { ...lookups, value: lookups.value.pullRequests } : lookups;
    },

    async readIssuesAndPullRequests(numbers, options = {}) {
      return read('readIssuesAndPullRequests', issueAndPullRequestNumbers(numbers), options);
    },

    async selectIssuesAndPullRequests<
      IssueField extends keyof Issue = never,
      PullRequestField extends keyof SelectedPullRequest = never,
    >(
      selection: {
        readonly issues?: FieldSelection<IssueField>;
        readonly pullRequests?: FieldSelection<PullRequestField>;
      },
      { projectFields, ...options }: IssueReadOptions = {}
    ) {
      const chosenIssues = chosen(selection.issues, 'issues');
      const chosenPullRequests = chosen(selection.pullRequests, 'pull requests');
      const wanted = issueAndPullRequestNumbers({
        issues: chosenIssues.numbers,
        pullRequests: chosenPullRequests.numbers,
      });
      return answer(
        'selectIssuesAndPullRequests',
        options,
        (): Reading<SelectedIssuesAndPullRequests<IssueField, PullRequestField>> => {
          const issues = wanted.issues.map((number) => ({
            number,
            issue: simulation.issue(number),
          }));
          const pullRequests = wanted.pullRequests.map((number) => ({
            number,
            pullRequest: simulation.pullRequest(number),
          }));
          return {
            value: {
              issues: issues.map(({ number, issue }) =>
                itemRead(
                  'issue',
                  number,
                  issue && withProjectFields(issue, projectFields),
                  chosenIssues.fields
                )
              ),
              pullRequests: pullRequests.map(({ number, pullRequest }) =>
                itemRead(
                  'pullRequest',
                  number,
                  pullRequest && selectedPullRequest(pullRequest),
                  chosenPullRequests.fields
                )
              ),
            },
            errors: missingItems(issues, pullRequests),
            expects: reportsMissingItem,
          };
        },
        selectionCost({
          issues: { count: wanted.issues.length, fields: chosenIssues.fields },
          pullRequests: {
            count: wanted.pullRequests.length,
            fields: chosenPullRequests.fields,
          },
        })
      );
    },
  };
}

function isUserReviewer(reviewer: RequestedReviewer): reviewer is User {
  return reviewer.__typename === 'User';
}
