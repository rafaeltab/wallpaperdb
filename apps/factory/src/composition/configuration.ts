import { homedir } from 'node:os';
import { join } from 'node:path';
import type { GitHubTarget } from '@wallpaperdb/factory-adapter-github';
import { defaultAgentReconciliationLimit } from '@wallpaperdb/factory-capabilities/job';
import { z } from 'zod';

const httpUrl = z
  .string()
  .url()
  .refine((value) => {
    try {
      return ['http:', 'https:'].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  }, 'Expected an HTTP or HTTPS URL');

export const wallpaperdbGitHub: GitHubTarget = {
  owner: 'rafaeltab',
  repository: 'wallpaperdb',
  project: { owner: 'rafaeltab', number: 7 },
};

/** Reads Factory's configuration from its environment, with the defaults of each setting. */
export function factoryConfiguration(environment: NodeJS.ProcessEnv) {
  return z
    .object({
      FACTORY_AGENT_RECONCILIATION_LIMIT: z.coerce
        .number()
        .int()
        .min(0)
        .max(100)
        .default(defaultAgentReconciliationLimit),
      FACTORY_PROJECT: z.string().min(1),
      FACTORY_GITHUB_API_URL: httpUrl.default('https://api.github.com'),
      FACTORY_OTEL_ENDPOINT: z
        .string()
        .url()
        .refine((value) => /^https?:/.test(value))
        .optional(),
      FACTORY_T3_MCP_ENDPOINT: httpUrl.optional(),
      FACTORY_T3_OBSERVER_ORIGIN: httpUrl.optional(),
      FACTORY_T3_AUTH_BASE_DIR: z.string().startsWith('/').optional(),
      FACTORY_T3_MCP_AUTHORIZATION_FILE: z.string().startsWith('/').optional(),
      FACTORY_T3_CONNECT_ORIGIN: z
        .string()
        .url()
        .refine((value) => {
          const url = new URL(value);
          return (
            url.protocol === 'https:' &&
            !url.username &&
            !url.password &&
            url.pathname === '/' &&
            !url.search &&
            !url.hash
          );
        })
        .optional(),
      FACTORY_T3_PROJECT_ID: z.string().min(1),
      FACTORY_PR_BASE: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/)
        .default('main'),
      FACTORY_BASE: z.string().regex(/^[a-f0-9]{40}$/),
      // An operator override. Otherwise Factory follows T3's active runtime.
      FACTORY_T3_BINARY: z.string().startsWith('/').optional(),
      FACTORY_T3_HOME: z.string().startsWith('/').default(join(homedir(), '.t3')),
      FACTORY_STATE: z.string().startsWith('/'),
      FACTORY_HOST: z
        .string()
        .ip()
        .default('127.0.0.1')
        .refine(
          (host) =>
            host === '127.0.0.1' ||
            host === '::1' ||
            /^100\.(6[4-9]|[789]\d|1[01]\d|12[0-7])\./.test(host)
        ),
      FACTORY_PORT: z.coerce
        .number()
        .int()
        .min(0)
        .max(65535)
        .refine((port) => port === 0 || port >= 1024)
        .default(9400),
    })
    .parse(environment);
}
