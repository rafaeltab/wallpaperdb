import type {
  CallOptions,
  GitHub,
  IndexedProjectItem,
  ListedProjectItem,
} from '@wallpaperdb/github-sdk';
import { type PageBounds, pageBounds, reportsMissing } from '../answers/reads.js';
import type { GitHubSimulation, OperationName, ProjectItemFilter } from '../contract.js';
import { type Answer, answerPages } from './sdk-answers.js';

type ProjectOperations = Pick<GitHub, 'readProject' | 'listProjectItems' | 'readProjectIndex'>;
type Contents = readonly ('Issue' | 'PullRequest')[];

const everyContent: Contents = ['Issue', 'PullRequest'];

export const reportsMissingProject = reportsMissing('repositoryOwner', 'projectV2');

/** What the SDK's document selects of an item's content when it reads only these kinds. */
function indexedContent(
  content: ListedProjectItem['content'],
  contents: Contents
): IndexedProjectItem['content'] {
  if (content === null) return null;
  if (content.__typename === 'DraftIssue' || !contents.includes(content.__typename)) {
    return { __typename: content.__typename };
  }
  if (content.__typename === 'Issue') {
    const { number, state, updatedAt, url } = content;
    return { __typename: 'Issue', number, state, updatedAt, url };
  }
  const { number, state, updatedAt, url } = content;
  return { __typename: 'PullRequest', number, state, updatedAt, url };
}

export function projectOperations(simulation: GitHubSimulation, answer: Answer): ProjectOperations {
  const items = (
    operation: OperationName,
    options: CallOptions,
    bounds: PageBounds,
    filter: ProjectItemFilter
  ) =>
    answerPages(
      answer,
      operation,
      options,
      bounds,
      (start, size) => {
        const matching = simulation.projectItems(filter);
        return {
          value: { entries: matching.slice(start, start + size), total: matching.length },
          expects: reportsMissingProject,
        };
      },
      () => undefined
    );

  return {
    readProject: (options = {}) =>
      answer('readProject', options, () => ({
        value: simulation.project(),
        expects: reportsMissingProject,
      })),

    async listProjectItems({ query = '', archivedStates, limit, pageSize, ...options } = {}) {
      const filter = { query, archivedStates: archivedStates ?? null };
      const bounds = pageBounds(pageSize, limit);
      const listed = await items('listProjectItems', options, bounds, filter);
      if (!listed.ok) return listed;
      const { entries, total } = listed.value;
      return {
        ...listed,
        value: { projectId: simulation.project().id, items: entries, totalCount: total },
      };
    },

    async readProjectIndex({
      query = '',
      contents = everyContent,
      limit,
      pageSize,
      ...options
    } = {}) {
      const filter = { query, archivedStates: null };
      const bounds = pageBounds(pageSize, limit);
      const listed = await items('readProjectIndex', options, bounds, filter);
      if (!listed.ok) return listed;
      const { entries, total } = listed.value;
      const branch = simulation.repository().defaultBranchRef;
      return {
        ...listed,
        value: {
          projectId: simulation.project().id,
          defaultBranch: branch?.target ? { name: branch.name, oid: branch.target.oid } : null,
          items: entries.map(({ content, id, isArchived, updatedAt }) => ({
            content: indexedContent(content, contents),
            id,
            isArchived,
            updatedAt,
          })),
          totalCount: total,
        },
      };
    },
  };
}
