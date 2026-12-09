// User-facing text of the Admission capability.
export const issueNotInLatestCompleteSync = 'Issue is not in the latest complete sync.';
export const prerequisiteNotOnProject = (blocker: number) =>
  `Prerequisite #${blocker} is not on the WallpaperDB Project in the latest sync.`;
export const prerequisiteNoDefaultBranch = (blocker: number) =>
  `Prerequisite #${blocker} has no synced default branch to land on.`;
export const prerequisiteClosedWithoutUniqueLanding = (blocker: number, branch: string) =>
  `Prerequisite #${blocker} is closed without a unique closing pull request landed on ${branch}.`;
export const prerequisiteLandingNotOnDefaultBranch = (
  blocker: number,
  pull: number,
  branch: string
) => `Prerequisite #${blocker} landed in #${pull}, which ${branch} does not contain.`;
export const prerequisiteOpenWithoutFactoryPull = (blocker: number) =>
  `Prerequisite #${blocker} is open without a pull request published by the factory.`;
export const prerequisitePullNotInLatestSync = (blocker: number, pull: number) =>
  `Prerequisite #${blocker} pull request #${pull} is not in the latest sync.`;
export const prerequisitePullRebasedAfterSync = (blocker: number, pull: number) =>
  `Prerequisite #${blocker} pull request #${pull} was rebased by the factory after the latest sync.`;
export const prerequisitePullIneligible = (blocker: number, pull: number) =>
  `Prerequisite #${blocker} pull request #${pull} is closed, conflicting or unrecognized.`;
export const prerequisitePullMovedPastPublishedHead = (blocker: number, pull: number) =>
  `Prerequisite #${blocker} pull request #${pull} moved past the head the factory published.`;
export const prerequisitePullNoEligibleCi = (blocker: number, pull: number) =>
  `Prerequisite #${blocker} pull request #${pull} has no eligible CI on its head.`;
export const blockerAddedSinceSync = (blockers: string) =>
  `Blocker ${blockers} was added since the sync.`;
export const blockerPullCouldNotBeRead = (pull: number, blocker: number) =>
  `Pull request #${pull} of blocker #${blocker} could not be read.`;
export const blockerPullChangedSinceSync = (pull: number, blocker: number) =>
  `Pull request #${pull} of blocker #${blocker} changed its head or state since the sync.`;
export const blockerCouldNotBeRead = (blocker: number) => `Blocker #${blocker} could not be read.`;
export const admissionRuleNoLongerHolds = 'An admission rule no longer holds.';
