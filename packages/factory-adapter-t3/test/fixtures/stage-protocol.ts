import { Effect } from 'effect';
import { t3Execution } from '../../src/index.js';
import type { Intent, StageRequest } from '@wallpaperdb/factory-capabilities/job';
import { protocol } from '@wallpaperdb/factory-test-fixtures';
import { mainTip } from './main-tip.js';

export type Fixture = {
  host: Awaited<ReturnType<typeof protocol>>;
  adapter: ReturnType<typeof t3Execution>;
  intent: Intent;
  request: StageRequest;
  review: StageRequest;
};
export function instruction(intent: Intent, request: StageRequest) {
  return {
    role: 'user',
    text: `Factory instruction ${intent.id}:${request.deliveryIndex ?? request.index}.`,
  };
}
export function state(intent: Intent, head: string) {
  return {
    version: 1,
    kind: 'state',
    jobId: intent.id,
    implemented: String(intent.issue),
    base: intent.base,
    checked: head,
    reviewed: head,
    published: head,
    checks: { format: true, lint: true, tests: true, coverage: true, crap: true },
  };
}
export function response(intent: Intent, head: string) {
  return { role: 'assistant', runId: 'run-1', text: JSON.stringify(state(intent, head)) };
}
export async function stageFixture(check: (fixture: Fixture) => Promise<void>) {
  const host = await protocol({ persistentT3Reads: true });
  const previousPath = process.env.PATH;
  process.env.PATH = `${host.directory}:${previousPath}`;
  const previous = process.env.FACTORY_FIXTURE;
  process.env.FACTORY_FIXTURE = host.configFile;
  try {
    const adapter = t3Execution({
      readMainTip: mainTip(host),
      binary: host.binary,
      project: host.repository,
      projectId: 'project-id',
      ...host.mcp,
    });
    const intent: Intent = {
      id: '1',
      issue: 577,
      issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/577',
      base: host.base,
      context: '',
      branch: 'factory/job-1',
      createdAt: 1,
      expectedStage: 'implementation',
    };
    const request: StageRequest = {
      index: 0,
      stage: 'implementation',
      threadId: 'thread-live',
      commit: host.base,
      previousRunId: null,
    };
    const review: StageRequest = { ...request, index: 1, stage: 'review', previousRunId: 'run-1' };
    await Effect.runPromise(adapter.launch(intent));
    await check({ host, adapter, intent, request, review });
  } finally {
    if (previous === undefined) delete process.env.FACTORY_FIXTURE;
    else process.env.FACTORY_FIXTURE = previous;
    process.env.PATH = previousPath;
    await host.cleanup();
  }
}
