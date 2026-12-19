import type { Issue } from '@wallpaperdb/github-sdk';
import type { GitHubTester } from '@wallpaperdb/github-tester';

type ProjectItem = Issue['projectItems'][number];

/** The item an issue has once it is on a Project of `owner` with this number and status. */
export async function projectItem(
  github: GitHubTester,
  {
    owner = 'rafaeltab',
    number = 7,
    status,
  }: { owner?: string; number?: number; status: string | null }
): Promise<ProjectItem> {
  const issue = github.createIssue();
  github.addProjectItem(issue);
  github.setProjectFieldValue(issue, 'Status', status);
  const read = await github.github.selectIssuesAndPullRequests(
    { issues: { numbers: [issue], fields: ['projectItems'] } },
    { projectFields: ['Status'] }
  );
  const [selected] = read.ok ? read.value.issues : [];
  const [item] = selected?.ok ? selected.item.projectItems : [];
  if (!item) throw new Error('The simulated Project has no item');
  return {
    ...item,
    project: { ...item.project, number, owner: { ...item.project.owner, login: owner } },
  };
}
