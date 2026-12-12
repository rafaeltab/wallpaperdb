import type { GitHub } from '@wallpaperdb/github-sdk';
import type { GitHubSimulation } from './contract.js';
import { pageBounds } from './reads.js';
import { type Answer, answerPages } from './sdk-answers.js';

type ProjectOperations = Pick<GitHub, 'readProject' | 'listProjectItems'>;

export function projectOperations(simulation: GitHubSimulation, answer: Answer): ProjectOperations {
  return {
    readProject: (options = {}) =>
      answer('readProject', options, () => ({ value: simulation.project() })),

    async listProjectItems({ query = '', archivedStates, limit, pageSize, ...options } = {}) {
      const filter = { query, archivedStates: archivedStates ?? null };
      const listed = await answerPages(
        answer,
        'listProjectItems',
        options,
        pageBounds(pageSize, limit),
        (start, size) => {
          const matching = simulation.projectItems(filter);
          return {
            value: { entries: matching.slice(start, start + size), total: matching.length },
          };
        },
        () => undefined
      );
      if (!listed.ok) return listed;
      const { entries, total } = listed.value;
      return {
        ...listed,
        value: { projectId: simulation.project().id, items: entries, totalCount: total },
      };
    },
  };
}
