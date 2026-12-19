import { accessChecks } from './access-checks.js';
import { batchedReads } from './batched-reads.js';
import { checkRequirementReads } from './check-requirements.js';
import { commitOperations } from './commit-operations.js';
import type { GitHub, GitHubConfig } from './contract.js';
import { issueOperations } from './issue-operations.js';
import { projectOperations } from './project-operations.js';
import { pullRequestOperations } from './pull-request-operations.js';
import { rateLimitSchema } from './rate-limit.js';
import { readRepositoryData, readRepositoryDocument } from './repository.js';
import { createRequests } from './requests.js';
import { stackOperations } from './stack-operations.js';
import { createTransport } from './transport.js';
import { workflowOperations } from './workflow-operations.js';

export function createGitHub(config: GitHubConfig): GitHub {
  const requests = createRequests(createTransport(config));
  return {
    readRepository: (options = {}) =>
      requests.graphql(
        readRepositoryDocument,
        { owner: config.owner, name: config.repository },
        readRepositoryData,
        options
      ),
    readRateLimit: (options = {}) =>
      requests.rest({ method: 'GET', path: 'rate_limit' }, rateLimitSchema, options),
    ...accessChecks(requests, config),
    ...issueOperations(requests, config),
    ...pullRequestOperations(requests, config),
    ...batchedReads(requests, config),
    ...commitOperations(requests, config),
    ...checkRequirementReads(requests),
    ...workflowOperations(requests, config),
    ...projectOperations(requests, config),
    ...stackOperations(requests, config),
  };
}
