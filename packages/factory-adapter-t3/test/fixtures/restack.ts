import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeState, publisher, readRecord } from '@wallpaperdb/factory-platform';
import { fileMcpAuthorization } from '../../src/index.js';

interface FakeT3State {
  threads: {
    threadId: string;
    projectId: string;
    title: string;
    branch: string;
    worktreePath: string;
    providerInstanceId: string;
    model: string;
    status: string;
    pendingRequestCount: number;
    latestRunId: string;
    runs: { id: string; ordinal: number; status: string }[];
    messages: { role: string; runId?: string; text: string }[];
    pendingQuestion?: { id: string; text: string; startedAt: string };
    busyChild?: boolean;
  }[];
  sent: { threadId: string; message: string }[];
}

export async function setupRestackFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'factory-t3-restack-'));
  initializeState(directory);
  const project = join(directory, 'project');
  const worktree = join(directory, 'worktree');
  await mkdir(project, { recursive: true });
  await mkdir(worktree, { recursive: true });

  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  git(project, ['init', '--initial-branch=main']);
  git(project, ['config', 'user.name', 'Test']);
  git(project, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(join(project, 'base.txt'), 'base');
  git(project, ['add', '.']);
  git(project, ['commit', '-m', 'base']);
  const boundary = git(project, ['rev-parse', 'HEAD']);

  git(project, ['switch', '-c', 'topic']);
  await writeFile(join(project, 'topic.txt'), 'topic');
  git(project, ['add', '.']);
  git(project, ['commit', '-m', 'topic']);
  const oldHead = git(project, ['rev-parse', 'HEAD']);

  git(project, ['switch', 'main']);
  await writeFile(join(project, 'onto.txt'), 'onto');
  git(project, ['add', '.']);
  git(project, ['commit', '-m', 'onto']);
  const onto = git(project, ['rev-parse', 'HEAD']);

  await rm(worktree, { recursive: true, force: true });
  git(project, ['worktree', 'add', '-B', 'feat/700', worktree, onto]);

  const stateFile = join(directory, 't3-state.json');
  const saveState = (state: FakeT3State) => writeFile(stateFile, JSON.stringify(state, null, 2));
  const loadState = async (): Promise<FakeT3State> => JSON.parse(await readFile(stateFile, 'utf8'));
  await saveState({ threads: [], sent: [] });

  await writeFile(join(directory, 'auth'), 'Bearer controlled', { mode: 0o600 });
  const binary = join(directory, 't3');
  await writeFile(
    binary,
    `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = ${JSON.stringify(stateFile)};
const worktree = ${JSON.stringify(worktree)};
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'thread' && args[1] === 'list') {
  console.log(JSON.stringify(state.threads.map((t) => ({ threadId: t.threadId, title: t.title, status: t.status }))));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'show') {
  const thread = state.threads.find((t) => t.threadId === args[2]);
  if (!thread) process.exit(1);
  console.log(JSON.stringify({
    thread: {
      threadId: thread.threadId,
      projectId: thread.projectId,
      title: thread.title,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      providerInstanceId: thread.providerInstanceId,
      model: thread.model,
      status: thread.status,
      pendingRequestCount: thread.pendingRequestCount,
      latestRunId: thread.latestRunId,
    },
    messages: thread.messages,
  }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'start') {
  const flag = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const threadId = 'restack-thread-' + (state.threads.length + 1);
  state.threads.push({
    threadId,
    projectId: args[2],
    title: flag('--title'),
    branch: flag('--branch'),
    worktreePath: worktree,
    providerInstanceId: flag('--provider') || 'codex',
    model: flag('--model') || 'gpt-6.1-sol',
    status: 'running',
    pendingRequestCount: 0,
    latestRunId: 'run-1',
    runs: [{ id: 'run-1', ordinal: 1, status: 'running' }],
    messages: [{ role: 'user', text: args[3] }],
  });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ threadId }));
  process.exit(0);
}
if (args[0] === 'thread' && args[1] === 'send') {
  const thread = state.threads.find((t) => t.threadId === args[2]);
  state.sent.push({ threadId: args[2], message: args[3] });
  if (thread) {
    thread.status = 'running';
    thread.messages.push({ role: 'user', text: args[3] });
  }
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (args[0] === 'acp-mcp-call') {
  const tool = args[1];
  const input = JSON.parse(args[2]);
  if (tool === 't3_runtime_settings_read') {
    console.log(JSON.stringify({ structuredContent: { runtimeMode: 'full-access', providers: [] } }));
    process.exit(0);
  }
  if (tool === 't3_thread_create') {
    const threadId = 'restack-thread-' + (state.threads.length + 1);
    state.threads.push({
      threadId,
      projectId: input.projectId,
      title: input.title,
      branch: input.branch,
      worktreePath: worktree,
      providerInstanceId: 'codex',
      model: 'gpt-6.1-sol',
      status: 'running',
      pendingRequestCount: 0,
      latestRunId: 'run-1',
      runs: [{ id: 'run-1', ordinal: 1, status: 'running' }],
      messages: [{ role: 'user', text: input.message }],
    });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    console.log(JSON.stringify({ structuredContent: { threadId } }));
    process.exit(0);
  }
  if (tool === 't3_thread_read') {
    const thread = state.threads.find((t) => t.threadId === input.threadId);
    if (!thread) process.exit(1);
    const items = thread.pendingQuestion
      ? [{
          itemId: thread.pendingQuestion.id,
          runId: thread.latestRunId,
          type: 'user_input_request',
          status: 'waiting',
          text: thread.pendingQuestion.text,
          sourceThreadId: thread.threadId,
          visibility: 'local',
          position: 0,
          updatedAt: thread.pendingQuestion.startedAt,
        }]
      : [];
    console.log(JSON.stringify({
      structuredContent: {
        thread: {
          threadId: thread.threadId,
          status: thread.status,
          latestRunId: thread.latestRunId,
          pendingRequestCount: thread.pendingRequestCount,
          blockedOnThreadWait: false,
          pendingBackgroundTasks: [],
          activeRunId: thread.status === 'running' ? thread.latestRunId : null,
          pullRequests: [],
        },
        recentRuns: thread.runs.map((r) => ({
          runId: r.id,
          ordinal: r.ordinal,
          status: r.status,
          startedAt: '2026-12-09T00:00:00.000Z',
        })),
        items,
        hasMore: false,
        nextPosition: null,
      },
    }));
    process.exit(0);
  }
  if (tool === 't3_thread_list') {
    console.log(JSON.stringify({
      structuredContent: {
        threads: state.threads.map((t) => ({ threadId: t.threadId, parentThreadId: null, title: t.title, status: t.status })),
        nextCursor: null,
      },
    }));
    process.exit(0);
  }
}
process.exit(2);
`
  );
  await chmod(binary, 0o700);

  const initWorktreeOn = async (branch: string, from: string) => {
    git(worktree, ['checkout', '-B', branch, from]);
    git(worktree, ['config', 'user.name', 'Test']);
    git(worktree, ['config', 'user.email', 'test@example.invalid']);
    await writeFile(join(worktree, 'replayed.txt'), 'resolved');
    git(worktree, ['add', '.']);
    git(worktree, ['commit', '-m', 'replayed topic']);
    return git(worktree, ['rev-parse', 'HEAD']);
  };

  const openJournal = (name: string) => {
    const dir = join(directory, name);
    return {
      read: (record: string) => readRecord(dir, record),
      write: publisher(dir),
    };
  };

  return {
    directory,
    project,
    worktree,
    binary,
    boundary,
    oldHead,
    onto,
    git,
    saveState,
    loadState,
    initWorktreeOn,
    openJournal,
    mcp: {
      mcpEndpoint: 'http://127.0.0.1:1/mcp',
      mcpAuthorization: fileMcpAuthorization(join(directory, 'auth')),
    },
    cleanup: async () => {
      await rm(directory, { recursive: true, force: true });
    },
  };
}
