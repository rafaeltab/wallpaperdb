import type { Repository } from '@wallpaperdb/github-sdk';
import type { BranchState } from './branch-state.js';
import type { RepositoryChanges } from './contract.js';

export interface RepositoryState {
  read(): Repository;
  /** The name of the default branch. */
  defaultBranch(): string;
  update(changes: RepositoryChanges): void;
  setDefaultBranch(branch: { readonly name: string; readonly tip: string }): void;
}

const initialTip = '0000000000000000000000000000000000000001';
const initialBranch = 'main';

type Described = Omit<Repository, 'defaultBranchRef'>;

/** A new public repository with a `main` branch, seen by a viewer who administers it. */
function initialRepository(owner: string, name: string, createdAt: string): Described {
  const path = `/${owner}/${name}`;
  const url = `https://github.com${path}`;
  return {
    allowUpdateBranch: false,
    archivedAt: null,
    autoMergeAllowed: false,
    createdAt,
    databaseId: 1,
    deleteBranchOnMerge: false,
    description: null,
    descriptionHTML: '<div></div>',
    diskUsage: 0,
    forkCount: 0,
    forkingAllowed: true,
    fullDatabaseId: '1',
    hasDiscussionsEnabled: false,
    hasIssuesEnabled: true,
    hasProjectsEnabled: true,
    hasPullRequestsEnabled: true,
    hasSponsorshipsEnabled: false,
    hasVulnerabilityAlertsEnabled: false,
    hasWikiEnabled: true,
    homepageUrl: null,
    id: `R_${owner}_${name}`,
    isArchived: false,
    isBlankIssuesEnabled: true,
    isDisabled: false,
    isEmpty: false,
    isFork: false,
    isInOrganization: false,
    isLocked: false,
    isMirror: false,
    isPrivate: false,
    isSecurityPolicyEnabled: false,
    isTemplate: false,
    isUserConfigurationRepository: false,
    issueCreationPolicy: 'ALL',
    lockReason: null,
    mergeCommitAllowed: true,
    mergeCommitMessage: 'PR_TITLE',
    mergeCommitTitle: 'MERGE_MESSAGE',
    mirrorUrl: null,
    name,
    nameWithOwner: `${owner}/${name}`,
    openGraphImageUrl: `https://opengraph.githubassets.com/tester${path}`,
    owner: {
      __typename: 'User',
      id: `U_${owner}`,
      login: owner,
      url: `https://github.com/${owner}`,
      avatarUrl: `https://avatars.githubusercontent.com/${owner}`,
      resourcePath: `/${owner}`,
    },
    projectsResourcePath: `${path}/projects`,
    projectsUrl: `${url}/projects`,
    pullRequestCreationPolicy: 'ALL',
    pushedAt: createdAt,
    rebaseMergeAllowed: true,
    resourcePath: path,
    securityPolicyUrl: null,
    shortDescriptionHTML: '',
    squashMergeAllowed: true,
    squashMergeCommitMessage: 'COMMIT_MESSAGES',
    squashMergeCommitTitle: 'COMMIT_OR_PR_TITLE',
    sshUrl: `git@github.com:${owner}/${name}.git`,
    stargazerCount: 0,
    updatedAt: createdAt,
    url,
    usesCustomOpenGraphImage: false,
    viewerCanAdminister: true,
    viewerCanCreateIssues: true,
    viewerCanSeeIssueFields: true,
    viewerCanSubscribe: true,
    viewerCanUpdateTopics: true,
    viewerDefaultCommitEmail: null,
    viewerDefaultMergeMethod: 'MERGE',
    viewerHasStarred: false,
    viewerPermission: 'ADMIN',
    viewerPossibleCommitEmails: [],
    viewerSubscription: 'UNSUBSCRIBED',
    visibility: 'PUBLIC',
    webCommitSignoffRequired: false,
  };
}

export function createRepositoryState(
  owner: string,
  name: string,
  createdAt: string,
  branches: BranchState
): RepositoryState {
  let repository = initialRepository(owner, name, createdAt);
  let defaultBranch = initialBranch;
  branches.set(initialBranch, initialTip);
  return {
    read: () => structuredClone({ ...repository, defaultBranchRef: branches.ref(defaultBranch) }),
    defaultBranch: () => defaultBranch,
    update(changes) {
      const next = { ...repository, ...structuredClone(changes) };
      repository = {
        ...next,
        isPrivate: next.visibility !== 'PUBLIC',
        viewerCanAdminister: next.viewerPermission === 'ADMIN',
      };
    },
    setDefaultBranch({ name: branch, tip }) {
      branches.set(branch, tip);
      defaultBranch = branch;
    },
  };
}
