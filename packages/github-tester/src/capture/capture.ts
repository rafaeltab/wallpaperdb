import { basename } from 'node:path';
import { createGitHub, type GitHub } from '@wallpaperdb/github-sdk';
import type { Capture, CapturedOperation } from './contract.js';
import { describeFailure } from './failures.js';
import {
  type CapturedCall,
  capturedCalls,
  capturedFailures,
  capturedProject,
} from './operations.js';
import { prepareWrites } from './preparation.js';
import { type RecordingRelay, startRecordingRelay } from './relay.js';
import { redacted, scrubExchange, secretsIn } from './scrub.js';
import { storedCapturesDirectory, writeCaptures } from './store.js';

export interface CaptureOptions {
  /** REST root of the GitHub to capture, such as `https://api.github.com`. */
  readonly baseUrl: string;
  readonly token: string;
  readonly owner: string;
  readonly repository: string;
  /** Where the captures are stored, one file per operation. */
  readonly directory: string;
}

async function requirePrivate(github: GitHub, repository: string): Promise<void> {
  const read = await github.readRepository();
  if (!read.ok)
    throw new Error(`${repository} could not be read: ${describeFailure(read.failure)}`);
  if (read.value.visibility !== 'PRIVATE') {
    throw new Error(
      `${repository} is ${read.value.visibility}. Captures are taken only from a private repository.`
    );
  }
}

async function requirePrivateProject(github: GitHub, project: string): Promise<void> {
  const read = await github.readProject();
  if (!read.ok) throw new Error(`${project} could not be read: ${describeFailure(read.failure)}`);
  if (read.value.public) {
    throw new Error(`${project} is public. Captures are taken only from a private Project.`);
  }
}

async function captureCall(
  operation: CapturedOperation,
  call: CapturedCall,
  github: GitHub,
  relay: RecordingRelay,
  token: string
): Promise<Capture> {
  const before = relay.exchanges().length;
  const result = await call(github);
  const expected = capturedFailures[operation];
  if (!result.ok && result.failure.kind !== expected) {
    throw new Error(`${operation} failed: ${describeFailure(result.failure)}`);
  }
  if (result.ok && expected !== undefined) {
    throw new Error(`${operation} succeeded, and its capture is of GitHub answering ${expected}.`);
  }
  const exchanges = relay.exchanges().slice(before);
  return { operation, exchanges: exchanges.map((exchange) => scrubExchange(exchange, token)) };
}

function refuseSecrets(captures: readonly Capture[], token: string): void {
  for (const capture of captures) {
    const found = secretsIn(capture);
    if (JSON.stringify(capture).includes(token)) found.push('the token');
    if (found.length > 0) {
      throw new Error(`${capture.operation} holds ${found.join(', ')}. Nothing was stored.`);
    }
  }
}

/**
 * Makes every SDK operation against a private repository and the private capture Project of its
 * owner, and stores what was sent and answered, with secrets removed. Nothing is stored unless every operation is answered as its capture
 * expects. Resolves to the files.
 */
export async function captureGitHub(options: CaptureOptions): Promise<readonly string[]> {
  const { baseUrl, token, owner, repository, directory } = options;
  const project = { owner, number: capturedProject.number };
  const target = { token, owner, repository, project };
  const direct = createGitHub({ ...target, baseUrl });
  await requirePrivate(direct, `${owner}/${repository}`);
  await requirePrivateProject(direct, `Project ${project.number} of ${owner}`);
  await prepareWrites(direct, { baseUrl, token, owner, repository });
  const relay = await startRecordingRelay(baseUrl);
  try {
    const github = createGitHub({ ...target, baseUrl: relay.baseUrl });
    const captures: Capture[] = [];
    for (const [operation, call] of Object.entries(capturedCalls)) {
      if (!isCapturedOperation(operation)) continue;
      captures.push(await captureCall(operation, call, github, relay, token));
    }
    refuseSecrets(captures, token);
    return await writeCaptures(directory, captures);
  } finally {
    await relay.close();
  }
}

export interface RunOptions {
  readonly baseUrl?: string;
  readonly directory?: string;
}

const usage =
  'Set GITHUB_CAPTURE_TOKEN to a GitHub token and GITHUB_CAPTURE_REPOSITORY to the private capture repository as owner/name.';

/**
 * A token is one word of visible ASCII. Any other value is refused before it reaches a header,
 * because the HTTP client repeats a header value it rejects in its error.
 */
const tokenShape = /^[\x21-\x7e]+$/;

/** The capture script: reads its two inputs from the environment and resolves to an exit code. */
export async function runCapture(
  environment: Readonly<Record<string, string | undefined>>,
  report: (line: string) => void,
  { baseUrl = 'https://api.github.com', directory = storedCapturesDirectory }: RunOptions = {}
): Promise<number> {
  const token = environment.GITHUB_CAPTURE_TOKEN ?? '';
  const target = /^([^/\s]+)\/([^/\s]+)$/.exec(environment.GITHUB_CAPTURE_REPOSITORY ?? '');
  if (!tokenShape.test(token) || !target) {
    report(usage);
    return 1;
  }
  const [name, owner, repository] = target;
  const reportWithoutToken = (line: string) => report(line.replaceAll(token, redacted));
  try {
    const files = await captureGitHub({ baseUrl, token, owner, repository, directory });
    const names = files.map((file) => basename(file)).sort();
    reportWithoutToken(
      `Stored ${files.length} captures of ${name} in ${directory}: ${names.join(', ')}`
    );
    return 0;
  } catch (error) {
    reportWithoutToken(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function isCapturedOperation(name: string): name is CapturedOperation {
  return Object.hasOwn(capturedCalls, name);
}
