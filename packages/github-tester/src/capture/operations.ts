import type { GitHub, GitHubResult } from '@wallpaperdb/github-sdk';
import type { CapturedOperation } from './contract.js';

export type CapturedCall = (github: GitHub) => Promise<GitHubResult<unknown>>;

/**
 * What the capture repository holds for the capture to read, by issue number. The issue has two
 * labels, an assignee, a parent and two blocked-by dependencies, one closed and one open.
 */
export const captureRepository = { parent: 1, closedBlocker: 2, openBlocker: 3, issue: 4 } as const;

/**
 * The call the capture makes for each SDK operation, in the order they run. An operation the SDK
 * gains must be added here before the package compiles.
 */
export const capturedCalls: Readonly<Record<CapturedOperation, CapturedCall>> = {
  readRepository: (github) => github.readRepository(),
  readRateLimit: (github) => github.readRateLimit(),
  readIssue: (github) => github.readIssue(captureRepository.issue, { projectFields: ['Status'] }),
};
