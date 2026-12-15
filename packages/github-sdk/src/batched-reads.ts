import { z } from 'zod';
import { branchTip, defaultBranch, defaultBranchSelection } from './branches.js';
import type {
  BranchLookup,
  FieldSelection,
  GitHub,
  GitHubConfig,
  GitHubResult,
  GraphqlErrorDetail,
  IssueAndPullRequestLookups,
  IssueLookup,
  IssueReadOptions,
  ItemRead,
  ItemSelection,
  PullRequestLookup,
} from './contract.js';
import { fieldsOf } from './field-selection.js';
import {
  type Issue,
  issueFragments,
  issueSchema,
  projectFieldDeclarations,
  projectFieldVariables,
} from './issue.js';
import { named } from './names.js';
import { issueNumber, pullRequestNumber } from './numbers.js';
import { pullRequestFragments, pullRequestSchema } from './pull-request.js';
import { fragmentDefinitions } from './related-objects.js';
import { type Decoder, type Requests, undecodable } from './requests.js';
import {
  type SelectedPullRequest,
  selectedPullRequestFragments,
  selectedPullRequestSchema,
} from './selected-pull-request.js';

type BatchedReads = Pick<
  GitHub,
  'readIssues' | 'readPullRequests' | 'readIssuesAndPullRequests' | 'selectIssuesAndPullRequests'
>;

interface Wanted {
  readonly issues: readonly number[];
  readonly pullRequests: readonly number[];
}

interface WantedBranches {
  readonly branches: readonly string[];
  readonly defaultBranch: boolean;
}

const noBranches: WantedBranches = { branches: [], defaultBranch: false };

const issueAlias = (index: number) => `issue${index}`;
const pullRequestAlias = (index: number) => `pullRequest${index}`;

const branchAlias = (index: number) => `branch${index}`;

const selection = (alias: string, field: string, fragment: string) => `
    ${alias}: ${field}(number: $${alias}) {
      ...${fragment}
    }`;

const branchSelection = (alias: string) => `
    ${alias}: ref(qualifiedName: $${alias}) {
      target {
        oid
      }
    }`;

function batchDocument(
  name: string,
  wanted: Wanted,
  projectFields: readonly string[],
  definitions: readonly (readonly string[])[],
  { branches, defaultBranch: readsDefaultBranch }: WantedBranches = noBranches
): string {
  const issues = wanted.issues.map((_, index) => issueAlias(index));
  const pullRequests = wanted.pullRequests.map((_, index) => pullRequestAlias(index));
  const named = branches.map((_, index) => branchAlias(index));
  const declarations = [
    ...[...issues, ...pullRequests].map((alias) => `, $${alias}: Int!`),
    ...named.map((alias) => `, $${alias}: String!`),
  ].join('');
  const selections = [
    ...issues.map((alias) => selection(alias, 'issue', 'IssueFields')),
    ...pullRequests.map((alias) => selection(alias, 'pullRequest', 'PullRequestFields')),
    ...named.map(branchSelection),
    ...(readsDefaultBranch ? [`\n    ${defaultBranchSelection}`] : []),
  ].join('');
  return `query ${name}($owner: String!, $name: String!${declarations}${projectFieldDeclarations(projectFields)}) {
  repository(owner: $owner, name: $name) {${selections}
  }
  rateLimit {
    cost
  }
}

${fragmentDefinitions(...definitions)}`;
}

function aliased<Item extends z.ZodTypeAny>(
  numbers: readonly number[],
  alias: (index: number) => string,
  item: Item
) {
  return z.object({
    repository: z.object(
      Object.fromEntries(numbers.map((_, index) => [alias(index), item.nullable()]))
    ),
  });
}

function lookupsSchema(wanted: Wanted, projectFields: readonly string[]) {
  return z.intersection(
    aliased(wanted.issues, issueAlias, issueSchema(projectFields)).transform(({ repository }) => ({
      issues: wanted.issues.map(
        (number, index): IssueLookup => ({ number, issue: repository[issueAlias(index)] })
      ),
    })),
    aliased(wanted.pullRequests, pullRequestAlias, pullRequestSchema).transform(
      ({ repository }) => ({
        pullRequests: wanted.pullRequests.map(
          (number, index): PullRequestLookup => ({
            number,
            pullRequest: repository[pullRequestAlias(index)],
          })
        ),
      })
    )
  );
}

function itemRead<Item>(number: number, subject: string, answered: unknown, item: Decoder<Item>) {
  if (answered === null) {
    const message = `The repository has no ${subject} ${number}.`;
    return { number, ok: false, failure: { kind: 'not-found', status: 200, message } } as const;
  }
  const decoded = item.safeParse(answered);
  return decoded.success
    ? ({ number, ok: true, item: decoded.data } as const)
    : ({ number, ok: false, failure: undecodable(decoded.error) } as const);
}

/** Decodes each item by itself, so one that cannot be read leaves the others readable. */
function itemReads<Item>(
  numbers: readonly number[],
  alias: (index: number) => string,
  subject: string,
  item: Decoder<Item>
) {
  return aliased(numbers, alias, z.record(z.unknown())).transform(({ repository }) =>
    numbers.map(
      (number, index): ItemRead<Item> => itemRead(number, subject, repository[alias(index)], item)
    )
  );
}

/** GitHub answers `null` for an item it does not have and names it in a `NOT_FOUND` error. */
function reportsMissingItem({ type, path }: GraphqlErrorDetail): boolean {
  return (
    type === 'NOT_FOUND' &&
    path?.length === 2 &&
    path[0] === 'repository' &&
    /^(issue|pullRequest)\d+$/.test(String(path[1]))
  );
}

function branchReads({ branches, defaultBranch: readsDefaultBranch }: WantedBranches) {
  const tips = Object.fromEntries(branches.map((_, index) => [branchAlias(index), branchTip]));
  return z
    .object({
      repository: z
        .object(tips)
        .and(z.object({ defaultBranchRef: readsDefaultBranch ? defaultBranch : z.undefined() })),
    })
    .transform(({ repository }) => ({
      branches: branches.map(
        (name, index): BranchLookup => ({ name, oid: repository[branchAlias(index)] ?? null })
      ),
      defaultBranch: repository.defaultBranchRef ?? null,
    }));
}

const branchVariables = (branches: readonly string[]) =>
  Object.fromEntries(branches.map((name, index) => [branchAlias(index), `refs/heads/${name}`]));

function variables(wanted: Wanted): Record<string, number> {
  return Object.fromEntries([
    ...wanted.issues.map((number, index) => [issueAlias(index), number]),
    ...wanted.pullRequests.map((number, index) => [pullRequestAlias(index), number]),
  ]);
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

function atLeastOne(numbers: readonly number[], message: string): readonly number[] {
  if (numbers.length === 0) throw new RangeError(message);
  return numbers;
}

export function batchedReads(requests: Requests, config: GitHubConfig): BatchedReads {
  const repository = { owner: config.owner, name: config.repository };

  function read(
    name: string,
    wanted: Wanted,
    { projectFields = [], ...options }: IssueReadOptions
  ): Promise<GitHubResult<IssueAndPullRequestLookups>> {
    const selected = wanted.issues.length > 0 ? projectFields : [];
    return requests.graphql(
      batchDocument(name, wanted, selected, [
        wanted.issues.length > 0 ? issueFragments(selected) : [],
        wanted.pullRequests.length > 0 ? pullRequestFragments : [],
      ]),
      { ...repository, ...variables(wanted), ...projectFieldVariables(selected) },
      lookupsSchema(wanted, selected),
      options,
      reportsMissingItem
    );
  }

  return {
    async readIssues(numbers, options = {}) {
      atLeastOne(numbers, 'Reading issues needs at least one issue number.');
      const wanted = { issues: numbers.map(issueNumber), pullRequests: [] };
      const found = await read('ReadIssues', wanted, options);
      return found.ok ? { ...found, value: found.value.issues } : found;
    },

    async readPullRequests(numbers, options = {}) {
      atLeastOne(numbers, 'Reading pull requests needs at least one pull request number.');
      const wanted = { issues: [], pullRequests: numbers.map(pullRequestNumber) };
      const found = await read('ReadPullRequests', wanted, options);
      return found.ok ? { ...found, value: found.value.pullRequests } : found;
    },

    async readIssuesAndPullRequests({ issues = [], pullRequests = [] }, options = {}) {
      atLeastOne(
        [...issues, ...pullRequests],
        'Reading issues and pull requests needs at least one number.'
      );
      const wanted = {
        issues: issues.map(issueNumber),
        pullRequests: pullRequests.map(pullRequestNumber),
      };
      return read('ReadIssuesAndPullRequests', wanted, options);
    },

    async selectIssuesAndPullRequests<
      IssueField extends keyof Issue = never,
      PullRequestField extends keyof SelectedPullRequest = never,
    >(
      selection: ItemSelection<IssueField, PullRequestField>,
      { projectFields = [], ...options }: IssueReadOptions = {}
    ) {
      const issues = chosen(selection.issues, 'issues');
      const pullRequests = chosen(selection.pullRequests, 'pull requests');
      atLeastOne(
        [...issues.numbers, ...pullRequests.numbers],
        'Reading issues and pull requests needs at least one number.'
      );
      const wanted = {
        issues: issues.numbers.map(issueNumber),
        pullRequests: pullRequests.numbers.map(pullRequestNumber),
      };
      const wantedBranches = {
        branches: (selection.branches ?? []).map((name) => named(name, 'A branch name')),
        defaultBranch: selection.defaultBranch ?? false,
      };
      const readsProjects =
        wanted.issues.length > 0 && issues.fields.some((field) => field === 'projectItems');
      const chosenFields = readsProjects ? projectFields : [];
      const issue = fieldsOf<Issue, IssueField>(issueSchema(chosenFields).shape, issues.fields);
      const pullRequest = fieldsOf<SelectedPullRequest, PullRequestField>(
        selectedPullRequestSchema.shape,
        pullRequests.fields
      );
      const schema = z.intersection(
        itemReads(wanted.issues, issueAlias, 'issue', issue).transform((found) => ({
          issues: found,
        })),
        itemReads(wanted.pullRequests, pullRequestAlias, 'pull request', pullRequest).transform(
          (found) => ({ pullRequests: found })
        )
      );
      return requests.graphql(
        batchDocument(
          'SelectIssuesAndPullRequests',
          wanted,
          chosenFields,
          [
            wanted.issues.length > 0 ? issueFragments(chosenFields, issues.fields) : [],
            wanted.pullRequests.length > 0 ? selectedPullRequestFragments(pullRequests.fields) : [],
          ],
          wantedBranches
        ),
        {
          ...repository,
          ...variables(wanted),
          ...branchVariables(wantedBranches.branches),
          ...projectFieldVariables(chosenFields),
        },
        z.intersection(schema, branchReads(wantedBranches)),
        options,
        reportsMissingItem
      );
    },
  };
}
