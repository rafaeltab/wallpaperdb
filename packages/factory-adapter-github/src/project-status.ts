import { z } from 'zod';
import { GitHubAdapterError } from './errors.js';

type Read = (args: string[], signal?: AbortSignal) => Promise<unknown>;

const projectEvidence = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    repository: z.object({
      issue: z.object({
        number: z.number().int().positive(),
        url: z.string(),
        projectItems: z.object({
          nodes: z.array(
            z.object({
              project: z.object({
                number: z.number().int().positive(),
                owner: z.object({ login: z.string() }),
              }),
              fieldValueByName: z.object({ name: z.string() }).nullable(),
            })
          ),
          pageInfo: z.object({ hasNextPage: z.literal(false) }),
        }),
      }),
    }),
  }),
});

/**
 * Read the issue's WallpaperDB Project (rafaeltab project 7) status.
 * Returns null unless exactly one WallpaperDB item with a status exists.
 * Incomplete or mismatched evidence throws so callers fail closed.
 */
export async function readProjectStatus(
  gh: Read,
  issue: number,
  url: string,
  signal?: AbortSignal
): Promise<string | null> {
  const observed = projectEvidence.parse(
    await gh(
      [
        'api',
        'graphql',
        '-f',
        `query=query { repository(owner:"rafaeltab",name:"wallpaperdb") { issue(number:${issue}) { number url projectItems(first:100) { nodes { project { number owner { ... on User { login } ... on Organization { login } } } fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } pageInfo { hasNextPage } } } } }`,
      ],
      signal
    )
  ).data.repository.issue;
  if (observed.number !== issue || observed.url !== url)
    throw new GitHubAdapterError({ message: 'Mismatched project issue' });
  const items = observed.projectItems.nodes.filter(
    (item) => item.project.owner.login === 'rafaeltab' && item.project.number === 7
  );
  return items.length === 1 ? (items[0]?.fieldValueByName?.name ?? null) : null;
}
