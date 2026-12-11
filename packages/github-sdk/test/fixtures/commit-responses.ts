import type { BranchRef, CommitComparison, RestCommit, RestUser } from '../../src/index.js';

const api = 'https://api.github.com';
const repository = `${api}/repos/octo-org/demo`;
const web = 'https://github.com/octo-org/demo';

const hubot: RestUser = {
  avatar_url: 'https://avatars.githubusercontent.com/u/480938?v=4',
  events_url: `${api}/users/hubot/events{/privacy}`,
  followers_url: `${api}/users/hubot/followers`,
  following_url: `${api}/users/hubot/following{/other_user}`,
  gists_url: `${api}/users/hubot/gists{/gist_id}`,
  gravatar_id: '',
  html_url: 'https://github.com/hubot',
  id: 480938,
  login: 'hubot',
  node_id: 'MDQ6VXNlcjQ4MDkzOA==',
  organizations_url: `${api}/users/hubot/orgs`,
  received_events_url: `${api}/users/hubot/received_events`,
  repos_url: `${api}/users/hubot/repos`,
  site_admin: false,
  starred_url: `${api}/users/hubot/starred{/owner}{/repo}`,
  subscriptions_url: `${api}/users/hubot/subscriptions`,
  type: 'User',
  url: `${api}/users/hubot`,
  user_view_type: 'public',
};

const sha = (digit: string) => digit.repeat(40);

export function restCommit(oid: string, parents: readonly string[]): RestCommit {
  const signature = { name: 'Hubot', email: 'hubot@example.com', date: '2026-01-02T00:00:00Z' };
  return {
    author: hubot,
    comments_url: `${repository}/commits/${oid}/comments`,
    commit: {
      author: signature,
      comment_count: 0,
      committer: signature,
      message: `Commit ${oid.slice(0, 7)}`,
      tree: { sha: sha('e'), url: `${repository}/git/trees/${sha('e')}` },
      url: `${repository}/git/commits/${oid}`,
      verification: {
        payload: null,
        reason: 'unsigned',
        signature: null,
        verified: false,
        verified_at: null,
      },
    },
    committer: null,
    html_url: `${web}/commit/${oid}`,
    node_id: `C_${oid}`,
    parents: parents.map((parent) => ({
      html_url: `${web}/commit/${parent}`,
      sha: parent,
      url: `${repository}/commits/${parent}`,
    })),
    sha: oid,
    url: `${repository}/commits/${oid}`,
  };
}

const changedFile = (name: string) => ({
  additions: 1,
  blob_url: `${web}/blob/${sha('c')}/${name}`,
  changes: 1,
  contents_url: `${repository}/contents/${name}?ref=${sha('c')}`,
  deletions: 0,
  filename: name,
  patch: '@@ -0,0 +1 @@\n+line',
  raw_url: `${web}/raw/${sha('c')}/${name}`,
  sha: sha('f'),
  status: 'added' as const,
});

/** `main` and `feature/sdk` share `a…`; `main` gained `b…` and `feature/sdk` gained `c…`. */
export const divergedComparison: CommitComparison = {
  ahead_by: 1,
  base_commit: restCommit(sha('b'), [sha('a')]),
  behind_by: 1,
  commits: [restCommit(sha('c'), [sha('a')])],
  diff_url: `${web}/compare/main...feature/sdk.diff`,
  files: [changedFile('sdk.md')],
  html_url: `${web}/compare/main...feature/sdk`,
  merge_base_commit: restCommit(sha('a'), []),
  patch_url: `${web}/compare/main...feature/sdk.patch`,
  permalink_url: `${web}/compare/octo-org:bbbbbbb...octo-org:ccccccc`,
  status: 'diverged',
  total_commits: 1,
  url: `${repository}/compare/main...feature/sdk`,
};

export const changedFiles = (count: number) =>
  Array.from({ length: count }, (_, index) => changedFile(`file-${index}.md`));

const hubotActor = {
  __typename: 'User',
  avatarUrl: 'https://avatars.githubusercontent.com/u/480938?v=4',
  id: 'MDQ6VXNlcjQ4MDkzOA==',
  login: 'hubot',
  name: 'Hubot',
  resourcePath: '/hubot',
  url: 'https://github.com/hubot',
};

const parentCommit = {
  abbreviatedOid: 'aaaaaaa',
  commitResourcePath: `/octo-org/demo/commit/${sha('a')}`,
  commitUrl: `${web}/commit/${sha('a')}`,
  id: `C_${sha('a')}`,
  oid: sha('a'),
};

/** What the SDK reports for `branchRefAnswer()`. */
export const featureBranch: BranchRef = {
  id: 'REF_feature',
  name: 'feature/sdk',
  prefix: 'refs/heads/',
  target: {
    __typename: 'Commit',
    abbreviatedOid: 'ccccccc',
    additions: 1,
    author: {
      avatarUrl: hubotActor.avatarUrl,
      date: '2026-01-02T00:00:00Z',
      email: 'hubot@example.com',
      name: 'Hubot',
      user: hubotActor,
    },
    authoredByCommitter: false,
    authoredDate: '2026-01-02T00:00:00Z',
    changedFilesIfAvailable: 1,
    commitResourcePath: `/octo-org/demo/commit/${sha('c')}`,
    commitUrl: `${web}/commit/${sha('c')}`,
    committedDate: '2026-01-02T00:00:01Z',
    committedViaWeb: true,
    committer: {
      avatarUrl: 'https://avatars.githubusercontent.com/u/19864447?v=4',
      date: '2026-01-02T00:00:01Z',
      email: 'noreply@github.com',
      name: 'GitHub',
      user: null,
    },
    deletions: 0,
    id: `C_${sha('c')}`,
    message: 'Add the SDK\n\nWith a body.',
    messageBody: 'With a body.',
    messageBodyHTML: 'With a body.',
    messageHeadline: 'Add the SDK',
    messageHeadlineHTML: 'Add the SDK',
    oid: sha('c'),
    parents: [parentCommit],
    resourcePath: `/octo-org/demo/commit/${sha('c')}`,
    signature: {
      __typename: 'GpgSignature',
      email: 'noreply@github.com',
      isValid: true,
      payload: 'tree eeee\n',
      signature: '-----BEGIN PGP SIGNATURE-----\n-----END PGP SIGNATURE-----\n',
      signer: { ...hubotActor, login: 'web-flow', name: 'GitHub Web Flow' },
      state: 'VALID',
      verifiedAt: '2026-01-02T00:00:02Z',
      wasSignedByGitHub: true,
    },
    treeResourcePath: `/octo-org/demo/tree/${sha('c')}`,
    treeUrl: `${web}/tree/${sha('c')}`,
    url: `${web}/commit/${sha('c')}`,
    viewerCanSubscribe: true,
    viewerSubscription: 'SUBSCRIBED',
  },
};

/** `featureBranch` as GitHub answers it, with the parents of its commit in a connection. */
export function branchRefAnswer(hasNextPage = false) {
  const target = featureBranch.target;
  return {
    ...featureBranch,
    target: target && { ...target, parents: { nodes: target.parents, pageInfo: { hasNextPage } } },
  };
}
