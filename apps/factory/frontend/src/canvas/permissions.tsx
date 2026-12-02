import type { Board } from './model.js';

type PermissionReport = NonNullable<Board['meta']['factory']['permissions']>;
type Check = PermissionReport['checks'][number];

const operations: Record<Check['permission'], string> = {
  'issues-read': 'Read repository issues',
  'issues-write': 'Update repository issues',
  'pull-requests-read': 'Read pull requests',
  'pull-requests-write': 'Publish and retarget pull requests',
  'project-read': 'Read the WallpaperDB GitHub Project',
  'project-write': 'Update the WallpaperDB GitHub Project',
  'git-fetch': 'Read the base branch on origin',
  'git-push': 'Connect to origin for pushes',
  'actions-read': 'Read GitHub Actions runs',
  't3-orchestration': 'Launch and manage T3 threads',
};

const results: Record<Check['state'], string> = {
  granted: 'Granted',
  missing: 'Missing permission',
  unverified: 'Could not verify',
};

export function StartupPermissions({ report }: { report: PermissionReport }) {
  return (
    <section aria-label="Startup permissions">
      <h3>Startup permissions</h3>
      {report.automationBlocked && (
        <p>Automation is blocked. Correct the missing permissions and restart Factory.</p>
      )}
      <ul>
        {report.checks.map(({ permission, state }) => (
          <li key={permission}>
            {operations[permission]} <strong>{results[state]}</strong>
          </li>
        ))}
      </ul>
    </section>
  );
}
