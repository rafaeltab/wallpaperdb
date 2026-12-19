import type { Issue } from '@wallpaperdb/github-sdk';
import { issueContent } from './content-reads.js';
import type { SdkSend } from './sdk-requests.js';
import { GitHubAdapterError } from './errors.js';

type ProjectItem = Issue['projectItems'][number];

export const onProject = ({ project }: ProjectItem) =>
  project.number === 7 && project.owner.login === 'rafaeltab';

/** The option a Project item has chosen. A field that offers no options cannot be planned with. */
export function chosenOption(item: ProjectItem, field: 'Priority' | 'Size' | 'Status') {
  const value = item.fieldValues[field];
  if (!value) return null;
  if (!('optionId' in value) || value.optionId === null || value.name === null)
    throw new GitHubAdapterError({ message: `Project field ${field} is not a single selection` });
  return { optionId: value.optionId, name: value.name };
}

/**
 * Read the issue's WallpaperDB Project (rafaeltab project 7) status.
 * Returns null unless exactly one WallpaperDB item with a status exists.
 * Incomplete or mismatched evidence throws so callers fail closed.
 */
export async function readProjectStatus(
  send: SdkSend,
  issue: number,
  url: string,
  signal?: AbortSignal
): Promise<string | null> {
  const observed = await issueContent(send, issue, ['projectItems', 'url'], signal, ['Status']);
  if (observed.url !== url) throw new GitHubAdapterError({ message: 'Mismatched project issue' });
  const [item, ...others] = observed.projectItems.filter(onProject);
  return item && others.length === 0 ? (chosenOption(item, 'Status')?.name ?? null) : null;
}
