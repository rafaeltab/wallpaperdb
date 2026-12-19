import type { GitHub, GitHubResult } from '@wallpaperdb/github-sdk';
import type { CapturedOperation } from './contract.js';

export type CapturedCall = (github: GitHub) => Promise<GitHubResult<unknown>>;

/**
 * The call the capture makes for each SDK operation, in the order they run. An operation the SDK
 * gains must be added here before the package compiles.
 */
export const capturedCalls: Readonly<Record<CapturedOperation, CapturedCall>> = {
  readRepository: (github) => github.readRepository(),
  readRateLimit: (github) => github.readRateLimit(),
};
