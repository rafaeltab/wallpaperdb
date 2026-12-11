import { captureRepository } from '../../src/capture/operations.js';
import type { GitHubDsl } from '../../src/index.js';

/**
 * Tells the simulated GitHub the story the capture repository tells the real one: whatever a
 * capture holds must exist here too, because an answer is compared with GitHub's field by field.
 */
export function holdWhatTheCaptureReads(tester: GitHubDsl, owner: string): void {
  tester.updateRepository({ visibility: 'PRIVATE', description: 'Holds what the capture reads' });
  tester.setUser(owner, { name: 'The account that owns the capture repository' });
  tester.setLabel('bug', { description: "Something isn't working", isDefault: true });
  tester.setLabel('enhancement', { description: 'New feature or request', isDefault: true });
  const created = {
    parent: tester.createIssue({ title: 'Capture: parent issue', body: 'The parent.' }),
    closedBlocker: tester.createIssue({
      title: 'Capture: closed blocker',
      body: 'A closed blocker.',
      state: 'CLOSED',
    }),
    openBlocker: tester.createIssue({
      title: 'Capture: open blocker',
      body: 'An open blocker.',
      labels: ['bug'],
      assignees: [owner],
    }),
    issue: tester.createIssue({
      title: 'Capture: issue with labels, an assignee, a parent and blockers',
      body: 'The issue the capture reads.',
      labels: ['bug', 'enhancement'],
      assignees: [owner],
    }),
  };
  expect(created).toEqual(captureRepository);
  tester.setIssueParent(created.issue, created.parent);
  tester.addBlockedBy(created.issue, created.closedBlocker);
  tester.addBlockedBy(created.issue, created.openBlocker);
}
