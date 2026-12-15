import type { GitHub, GitHubConfig, GitHubResult } from './contract.js';
import { pageBounds, readPages } from './pagination.js';
import {
  listProjectItemsDocument,
  projectItemPage,
  readProjectData,
  readProjectDocument,
} from './project.js';
import type { Requests } from './requests.js';

type ProjectOperations = Pick<GitHub, 'readProject' | 'listProjectItems'>;

export function ofKnownOwner<Value>(
  read: GitHubResult<Value | null>,
  owner: string
): GitHubResult<Value> {
  if (!read.ok) return read;
  const { value, quota, scopes } = read;
  if (value !== null) return { ok: true, value, quota, scopes };
  const message = `GitHub has no user or organization ${owner}.`;
  return { ok: false, failure: { kind: 'not-found', status: 200, message }, quota, scopes };
}

export function projectOperations(requests: Requests, config: GitHubConfig): ProjectOperations {
  const project = { owner: config.project.owner, number: config.project.number };
  return {
    async readProject(options = {}) {
      const read = await requests.graphql(readProjectDocument, project, readProjectData, options);
      return ofKnownOwner(read, project.owner);
    },

    async listProjectItems({ query = '', archivedStates, limit, pageSize, ...options } = {}) {
      const filter = { query, archivedStates: archivedStates ?? null };
      let listed: string | undefined;
      const read = await readPages(
        null,
        pageBounds(pageSize, limit),
        async (after: string | null, first) => {
          const page = ofKnownOwner(
            await requests.graphql(
              listProjectItemsDocument,
              { ...project, first, after, ...filter },
              projectItemPage,
              options
            ),
            project.owner
          );
          if (!page.ok) return page;
          listed ??= page.value.projectId;
          if (page.value.projectId === listed) return page;
          const message = 'The pages GitHub answered belong to different Projects';
          const { quota, scopes } = page;
          return { ok: false, failure: { kind: 'incomplete-read', message }, quota, scopes };
        }
      );
      if (!read.ok) return read;
      const { entries, last } = read.value;
      return {
        ...read,
        value: { projectId: last.projectId, items: entries, totalCount: last.totalCount },
      };
    },
  };
}
