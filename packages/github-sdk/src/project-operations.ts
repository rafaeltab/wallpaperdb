import type {
  CallOptions,
  GitHub,
  GitHubConfig,
  GitHubResult,
  ProjectReference,
} from './contract.js';
import { notFound, reportsMissing } from './missing-objects.js';
import { type Page, type PageBounds, pageBounds, readPages } from './pagination.js';
import {
  listProjectItemsDocument,
  type MissingProject,
  missingOwner,
  projectItemPage,
  readProjectData,
  readProjectDocument,
} from './project.js';
import { indexedContents, projectIndexDocument, projectIndexPage } from './project-index.js';
import type { Requests } from './requests.js';
import type { CallScope } from './transport.js';

type ProjectOperations = Pick<GitHub, 'readProject' | 'listProjectItems' | 'readProjectIndex'>;

export const reportsMissingProject = reportsMissing('repositoryOwner', 'projectV2');

export function ofKnownProject<Value extends object>(
  read: GitHubResult<Value | MissingProject>,
  { owner, number }: ProjectReference
): GitHubResult<Value> {
  if (!read.ok) return read;
  const { value } = read;
  if (typeof value === 'object') return { ...read, value };
  const message =
    value === missingOwner
      ? `GitHub has no user or organization ${owner}.`
      : `${owner} has no Project ${number}.`;
  return notFound(message, read);
}

export function projectOperations(requests: Requests, config: GitHubConfig): ProjectOperations {
  const project = { owner: config.project.owner, number: config.project.number };

  /** Reads the pages of one Project's items and fails when GitHub answers with another Project. */
  async function readItems<Read extends Page<unknown, string> & { readonly projectId: string }>(
    bounds: PageBounds,
    options: CallOptions,
    readPage: (
      after: string | null,
      first: number,
      call: CallScope
    ) => Promise<GitHubResult<Read | MissingProject>>
  ) {
    let first: Read | undefined;
    const read = await readPages(
      null,
      bounds,
      options,
      async (after: string | null, size, call) => {
        const page = ofKnownProject(await readPage(after, size, call), project);
        if (!page.ok) return page;
        first ??= page.value;
        if (page.value.projectId === first.projectId) return page;
        const message = 'The pages GitHub answered belong to different Projects';
        const { quota, scopes } = page;
        return { ok: false, failure: { kind: 'incomplete-read', message }, quota, scopes };
      }
    );
    if (!read.ok) return read;
    return { ...read, value: { ...read.value, first: first ?? read.value.last } };
  }

  return {
    async readProject(options = {}) {
      const read = await requests.graphql(
        readProjectDocument,
        project,
        readProjectData,
        options,
        reportsMissingProject
      );
      return ofKnownProject(read, project);
    },

    async listProjectItems({ query = '', archivedStates, limit, pageSize, ...options } = {}) {
      const filter = { query, archivedStates: archivedStates ?? null };
      const read = await readItems(pageBounds(pageSize, limit), options, (after, first, call) =>
        requests.graphql(
          listProjectItemsDocument,
          { ...project, first, after, ...filter },
          projectItemPage,
          call,
          reportsMissingProject
        )
      );
      if (!read.ok) return read;
      const { entries, last } = read.value;
      return {
        ...read,
        value: { projectId: last.projectId, items: entries, totalCount: last.totalCount },
      };
    },

    async readProjectIndex({
      query = '',
      contents = indexedContents,
      limit,
      pageSize,
      ...options
    } = {}) {
      const read = await readItems(pageBounds(pageSize, limit), options, (after, first, call) =>
        requests.graphql(
          projectIndexDocument(contents),
          {
            owner: config.owner,
            name: config.repository,
            projectOwner: project.owner,
            projectNumber: project.number,
            first,
            after,
            query,
          },
          projectIndexPage(contents),
          call,
          reportsMissingProject
        )
      );
      if (!read.ok) return read;
      const { entries, first, last } = read.value;
      return {
        ...read,
        value: {
          projectId: last.projectId,
          defaultBranch: first.defaultBranch,
          items: entries,
          totalCount: last.totalCount,
        },
      };
    },
  };
}
