import { accessChecks } from './access-checks.js';
import { batchedReads } from './batched-reads.js';
import { checkRequirementReads } from './checks/check-requirements.js';
import { workflowOperations } from './checks/workflow-operations.js';
import { commitOperations } from './commits/commit-operations.js';
import type { GitHub, GitHubConfig } from './contract.js';
import { issueOperations } from './issues/issue-operations.js';
import { projectOperations } from './projects/project-operations.js';
import { pullRequestOperations } from './pull-requests/pull-request-operations.js';
import { rateLimitSchema } from './quota/rate-limit.js';
import { readRepositoryData, readRepositoryDocument } from './repository/repository.js';
import { stackOperations } from './stacks/stack-operations.js';
import { createRequests } from './transport/requests.js';
import { createTransport } from './transport/transport.js';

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
