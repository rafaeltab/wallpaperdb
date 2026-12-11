import type {
  GitHub,
  GitHubRefusal,
  GraphqlErrorDetail,
  ProjectReference,
  Repository,
} from '@wallpaperdb/github-sdk';
import type { UnsupportedByGitHubTester } from './unsupported.js';

export type OperationName = 'readRepository' | 'readRateLimit';

export interface ScriptedGraphqlError {
  /** GitHub's error class, such as `FORBIDDEN`. */
  readonly type?: string;
  readonly message: string;
  readonly path?: readonly (string | number)[];
}

/** What the simulated GitHub does with a request instead of answering it normally. */
export type ScriptedFailure =
  /** Closes the connection without answering. */
  | { readonly kind: 'unavailable' }
  /** Never answers, so the call ends when its caller's timeout or cancellation does. */
  | { readonly kind: 'timing-out' }
  | { readonly kind: 'secondary-rate-limit'; readonly retryAfterSeconds?: number }
  /** Answers with 401, 403, 404, 422 or a 5xx status. */
  | { readonly kind: 'http-status'; readonly status: number }
  /** Answers a GraphQL request with its data and these errors. */
  | { readonly kind: 'graphql-errors'; readonly errors: readonly ScriptedGraphqlError[] };

export interface FailureScope {
  /** Limits the script to requests for this operation. */
  readonly operation?: OperationName;
  /** How many requests fail. Defaults to one; `Infinity` fails them until the script is cleared. */
  readonly times?: number;
}

export type SimulatedFailure = ScriptedFailure | { readonly kind: 'primary-quota-exhausted' };

/** One request the simulated GitHub received, described the same way for every driver. */
export interface RecordedRequest {
  readonly operation: OperationName;
  readonly api: 'rest' | 'graphql';
  readonly resource: string;
  readonly cost: number;
  readonly at: string;
  /** `null` when GitHub answered the request normally. */
  readonly failure: SimulatedFailure | null;
}

export interface RecordedHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface HttpEndpoint {
  readonly baseUrl: string;
  readonly token: string;
  /** Every HTTP request the fake server received, including ones it refused. */
  requests(): readonly RecordedHttpRequest[];
}

export interface QuotaSnapshot {
  readonly resource: string;
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  readonly resetAtSeconds: number;
}

export interface Admission {
  readonly quota: QuotaSnapshot;
  readonly scopes: readonly string[] | null;
  readonly graphqlCost: number | null;
}

/** An answer in which GitHub refuses the request. */
export interface Refusal {
  readonly failure: GitHubRefusal['kind'];
  readonly status: number;
  readonly message: string;
  /** `null` when the answer carries no quota facts or token scopes. */
  readonly facts: Admission | null;
  readonly retryAfterSeconds: number | null;
  /** Set when GitHub reports the refusal as a GraphQL error entry instead of an HTTP error. */
  readonly graphqlErrorType: string | null;
}

export type RequestOutcome =
  | {
      readonly kind: 'answered';
      readonly admission: Admission;
      /** Errors GitHub reports beside the data it answers with. */
      readonly graphqlErrors: readonly GraphqlErrorDetail[];
    }
  | { readonly kind: 'refused'; readonly refusal: Refusal }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'timing-out' };

export interface SimulatedTarget {
  readonly owner: string;
  readonly repository: string;
  readonly project: ProjectReference;
  readonly token: string;
}

/** What a protocol driver needs from the model to answer its consumers. */
export interface GitHubSimulation {
  readonly target: SimulatedTarget;
  /** Records the request and decides how GitHub treats it, charging quota when it is answered. */
  receive(operation: OperationName): RequestOutcome;
  repository(): Repository;
  rateLimit(): {
    readonly resources: Readonly<Record<string, QuotaSnapshot>>;
    readonly rate: QuotaSnapshot;
  };
  /** Registers unsupported use so the test fails even when the consumer swallows the error. */
  unsupported(feature: string): UnsupportedByGitHubTester;
}

export interface ProtocolConnection {
  readonly github: GitHub;
  readonly http: HttpEndpoint | null;
  close(): Promise<void>;
}

export interface ProtocolDriver {
  readonly name: string;
  connect(simulation: GitHubSimulation): Promise<ProtocolConnection>;
}

/** Fields that follow from the target or from other settings are not set directly. */
export type RepositoryChanges = Partial<
  Omit<
    Repository,
    | 'databaseId'
    | 'defaultBranchRef'
    | 'fullDatabaseId'
    | 'id'
    | 'isEmpty'
    | 'isPrivate'
    | 'name'
    | 'nameWithOwner'
    | 'owner'
    | 'projectsResourcePath'
    | 'projectsUrl'
    | 'resourcePath'
    | 'sshUrl'
    | 'url'
    | 'viewerCanAdminister'
  >
>;

export interface QuotaSetting {
  readonly limit: number;
  readonly remaining?: number;
  readonly windowSeconds?: number;
}

export interface GitHubDsl {
  updateRepository(changes: RepositoryChanges): void;
  setDefaultBranch(branch: { readonly name: string; readonly tip: string }): void;
  setTokenScopes(scopes: readonly string[] | null): void;
  /** Starts a fresh quota window for the resource at the current tester time. */
  setQuota(resource: string, quota: QuotaSetting): void;
  advanceTime(milliseconds: number): void;
  /**
   * Fails the next request the script applies to. Scripts are used in the order they were made,
   * and one that carries GraphQL errors waits for a GraphQL request.
   */
  failNextRequest(failure: ScriptedFailure, scope?: FailureScope): void;
  clearScriptedFailures(): void;
  requests(): readonly RecordedRequest[];
}

export interface GitHubTesterOptions {
  readonly driver: ProtocolDriver;
  readonly owner?: string;
  readonly repository?: string;
  readonly project?: ProjectReference;
  readonly token?: string;
  readonly now?: string;
}

export interface GitHubTester extends GitHubDsl {
  readonly driver: string;
  /** The SDK interface a consumer under test talks to, served by the selected driver. */
  readonly github: GitHub;
  readonly http: HttpEndpoint | null;
  /** Rejects when the scenario used something the tester does not support. */
  stop(): Promise<void>;
}
