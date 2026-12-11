import type {
  BranchRef,
  ChangedFile,
  CommitComparison,
  CommitDetails,
  GitActor,
  RestCommit,
  RestUser,
  WorkflowRun,
} from '@wallpaperdb/github-sdk';
import { type BranchState, commitNamed, type StoredCommit } from './branch-state.js';
import { restRoot, restUser } from './rest-issues.js';
import { rendered, type SharedObjects } from './shared-objects.js';

export interface CommitViews {
  /**
   * What a workflow run tells of the commit it runs for, and the account that pushed it. Throws
   * when the repository has no such commit.
   */
  headCommit(oid: string): {
    readonly actor: RestUser;
    readonly commit: NonNullable<WorkflowRun['head_commit']>;
  };
  branchRef(name: string): BranchRef | null;
  comparison(base: string, head: string): CommitComparison | null;
}

/** The account GitHub signs the commits it makes with. */
const gitHubSigner = 'web-flow';
const gitHubCommitter = { name: 'GitHub', email: 'noreply@github.com' };

const signatureOf = (oid: string) =>
  `-----BEGIN PGP SIGNATURE-----\n\n${Buffer.from(commitNamed(`signature ${oid}`)).toString('base64')}\n-----END PGP SIGNATURE-----\n`;

const seconds = (at: string) => Date.parse(at) / 1000;

export function createCommitViews(
  owner: string,
  repository: string,
  branches: BranchState,
  shared: SharedObjects
): CommitViews {
  const path = `/${owner}/${repository}`;
  const web = `https://github.com${path}`;
  const rest = `${restRoot}/repos${path}`;
  shared.setUser(gitHubSigner, { name: 'GitHub Web Flow' });

  function authorOf({ author }: StoredCommit) {
    const user = shared.user(author);
    return { name: user.name ?? author, email: `${author}@users.noreply.github.com` };
  }

  function committerOf(commit: StoredCommit) {
    return commit.byGitHub ? gitHubCommitter : authorOf(commit);
  }

  /** The commit object Git signs, as GitHub reports it beside the signature. */
  function payloadOf(commit: StoredCommit): string {
    const signed = (who: { name: string; email: string }) =>
      `${who.name} <${who.email}> ${seconds(commit.at)} +0000`;
    return [
      `tree ${commitNamed(`tree of ${commit.oid}`)}`,
      ...commit.parents.map((parent) => `parent ${parent}`),
      `author ${signed(authorOf(commit))}`,
      `committer ${signed(committerOf(commit))}`,
      '',
      commit.message,
    ].join('\n');
  }

  function gitActor(commit: StoredCommit, who: 'author' | 'committer'): GitActor {
    const { name, email } = who === 'author' ? authorOf(commit) : committerOf(commit);
    const login = who === 'committer' && commit.byGitHub ? null : commit.author;
    return {
      avatarUrl: shared.actor(login ?? gitHubSigner).avatarUrl,
      date: commit.at,
      email,
      name,
      user: login === null ? null : shared.user(login),
    };
  }

  function details(commit: StoredCommit): CommitDetails {
    const [headline = '', ...rest] = commit.message.split('\n');
    const body = rest.join('\n').trim();
    const reference = branches.commit(commit.oid);
    return {
      __typename: 'Commit',
      ...reference,
      additions: commit.files.length,
      author: gitActor(commit, 'author'),
      authoredByCommitter: !commit.byGitHub,
      authoredDate: commit.at,
      changedFilesIfAvailable: commit.files.length,
      committedDate: commit.at,
      committedViaWeb: commit.byGitHub,
      committer: gitActor(commit, 'committer'),
      deletions: 0,
      message: commit.message,
      messageBody: body,
      messageBodyHTML: rendered.title(body),
      messageHeadline: headline,
      messageHeadlineHTML: rendered.title(headline),
      parents: commit.parents.map(branches.commit),
      resourcePath: reference.commitResourcePath,
      signature: commit.byGitHub
        ? {
            __typename: 'GpgSignature',
            email: gitHubCommitter.email,
            isValid: true,
            payload: payloadOf(commit),
            signature: signatureOf(commit.oid),
            signer: shared.user(gitHubSigner),
            state: 'VALID',
            verifiedAt: commit.at,
            wasSignedByGitHub: true,
          }
        : null,
      treeResourcePath: `${path}/tree/${commit.oid}`,
      treeUrl: `${web}/tree/${commit.oid}`,
      url: reference.commitUrl,
      viewerCanSubscribe: true,
      viewerSubscription: 'UNSUBSCRIBED',
    };
  }

  function restCommit(commit: StoredCommit): RestCommit {
    const { oid } = commit;
    const tree = commitNamed(`tree of ${oid}`);
    const committer = commit.byGitHub ? gitHubSigner : commit.author;
    return {
      author: restUser(shared.actor(commit.author)),
      comments_url: `${rest}/commits/${oid}/comments`,
      commit: {
        author: { ...authorOf(commit), date: commit.at },
        comment_count: 0,
        committer: { ...committerOf(commit), date: commit.at },
        message: commit.message,
        tree: { sha: tree, url: `${rest}/git/trees/${tree}` },
        url: `${rest}/git/commits/${oid}`,
        verification: commit.byGitHub
          ? {
              payload: payloadOf(commit),
              reason: 'valid',
              signature: signatureOf(oid),
              verified: true,
              verified_at: commit.at,
            }
          : {
              payload: null,
              reason: 'unsigned',
              signature: null,
              verified: false,
              verified_at: null,
            },
      },
      committer: restUser(shared.actor(committer)),
      html_url: `${web}/commit/${oid}`,
      node_id: `C_${oid}`,
      parents: commit.parents.map((parent) => ({
        html_url: `${web}/commit/${parent}`,
        sha: parent,
        url: `${rest}/commits/${parent}`,
      })),
      sha: oid,
      url: `${rest}/commits/${oid}`,
    };
  }

  function changedFile(filename: string, head: string): ChangedFile {
    const encoded = encodeURIComponent(filename);
    return {
      additions: 1,
      blob_url: `${web}/blob/${head}/${encoded}`,
      changes: 1,
      contents_url: `${rest}/contents/${encoded}?ref=${head}`,
      deletions: 0,
      filename,
      patch: `@@ -0,0 +1 @@\n+${filename}`,
      raw_url: `${web}/raw/${head}/${encoded}`,
      sha: commitNamed(`blob ${filename}`),
      status: 'added',
    };
  }

  return {
    headCommit(oid) {
      const commit = branches.stored(oid);
      return {
        actor: restUser(shared.actor(commit.author)),
        commit: {
          author: authorOf(commit),
          committer: committerOf(commit),
          id: oid,
          message: commit.message,
          timestamp: commit.at,
          tree_id: commitNamed(`tree of ${oid}`),
        },
      };
    },
    branchRef(name) {
      const ref = branches.ref(name);
      const tip = branches.tip(name);
      if (!ref || tip === null) return null;
      return { ...ref, target: details(branches.stored(tip)) };
    },
    comparison(base, head) {
      const [from, to] = [branches.resolve(base), branches.resolve(head)];
      const compared = from && to && branches.compare(from, to);
      if (!compared) return null;
      const range = `${base}...${head}`;
      const abbreviated = (commit: StoredCommit) => `${owner}:${commit.oid.slice(0, 7)}`;
      return {
        ahead_by: compared.ahead.length,
        base_commit: restCommit(from),
        behind_by: compared.behindBy,
        commits: compared.ahead.map(restCommit),
        diff_url: `${web}/compare/${range}.diff`,
        files: compared.files.map((file) => changedFile(file, to.oid)),
        html_url: `${web}/compare/${range}`,
        merge_base_commit: restCommit(compared.mergeBase),
        patch_url: `${web}/compare/${range}.patch`,
        permalink_url: `${web}/compare/${abbreviated(from)}...${abbreviated(to)}`,
        status: compared.status,
        total_commits: compared.ahead.length,
        url: `${rest}/compare/${range}`,
      };
    },
  };
}
