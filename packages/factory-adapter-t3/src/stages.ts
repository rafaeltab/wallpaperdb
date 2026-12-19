import { T3AdapterError } from './errors.js';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  type Execution,
  type Intent,
  type Observation,
  type StageEvidence,
  type StageRequest,
  type ReconciliationReason,
  Unavailable,
} from '@wallpaperdb/factory-capabilities/job';
import { command } from '@wallpaperdb/factory-platform';
import { type ReadMainTip, verifiedComparison } from './comparison.js';
import { receiptSchema, latestStructured, responseValue } from './response.js';
import { latestRunFields, type ObservedRun } from './runs.js';
import { settledLineage, type LineageActivity } from './usage-limit.js';
import {
  deliveryIdentity,
  factoryCiInstructions,
  requiresPublishedReceipt,
  stagePrompt,
} from './stage-prompts.js';

const historyWindow = 1000;

const stageDetail = z.object({
  thread: z.object({
    threadId: z.string(),
    ...latestRunFields,
    status: z.string(),
    pendingRequestCount: z.number(),
    pullRequests: z.array(z.object({ url: z.string() })).optional(),
  }),
  messages: z.array(z.object({ role: z.string(), runId: z.string().optional(), text: z.string() })),
});
type StageDetail = z.infer<typeof stageDetail>;
type FoundBinding = Extract<Observation, { kind: 'found' }>;
type InspectionPurpose = Parameters<Execution['inspectStage']>[2];
type StageRun = { detail: StageDetail; run: ObservedRun };

export function stageExecution(
  call: (args: string[], signal?: AbortSignal) => Promise<unknown>,
  observe: Execution['observe'],
  prBase: string,
  linkedPullRequests: (threadId: string, signal?: AbortSignal) => Promise<string[]>,
  sendHelp: (signal?: AbortSignal) => Promise<string>,
  inactive: (
    threadId: string,
    runId: string | null,
    signal?: AbortSignal
  ) => Promise<LineageActivity>,
  latestRun: (
    thread: StageDetail['thread'],
    signal?: AbortSignal
  ) => Promise<ObservedRun | undefined>,
  readMainTip: ReadMainTip,
  sendMcp?: (
    intent: Intent,
    request: StageRequest,
    prompt: string,
    signal?: AbortSignal
  ) => Promise<unknown>,
  ciInstructions: Effect.Effect<string, Unavailable> = Effect.succeed(factoryCiInstructions([]))
): Pick<Execution, 'inspectStage' | 'sendStage'> {
  async function readStageRun(
    binding: FoundBinding,
    intent: Intent,
    request: StageRequest,
    purpose: InspectionPurpose,
    signal: AbortSignal
  ): Promise<StageRun | null> {
    const boundRun = binding.run;
    if (!boundRun) return unsettledRead(purpose, 'The owning T3 run is unavailable');
    const raw = await call(['show', request.threadId, '--messages', String(historyWindow)], signal);
    const detail = stageDetail.parse(raw);
    const historyChanged = 'T3 publication history changed before receipt verification';
    if (detail.thread.threadId !== request.threadId || boundRun.id !== detail.thread.latestRunId)
      return unsettledRead(purpose, historyChanged);
    detail.messages = scopeStageMessages(detail.messages, intent, request, binding.manual, purpose);
    if (!isSettledThreadStatus(detail.thread.status) || detail.thread.pendingRequestCount !== 0)
      return unsettledRead(purpose, 'Owning thread changed before receipt verification');
    const run = await latestRun(detail.thread, signal);
    if (!run || run.ordinal !== boundRun.ordinal) return unsettledRead(purpose, historyChanged);
    return { detail, run };
  }

  async function verifyStageReceipt(
    { detail, run }: StageRun,
    worktree: string,
    { original, intent }: { original: Intent; intent: Intent },
    request: StageRequest,
    signal: AbortSignal
  ): Promise<StageEvidence | null> {
    const observed = completedReceipt(detail, intent, request);
    if (!observed)
      return pendingWorktree(pendingRun(detail, request, intent, run), worktree, signal);

    const { thread, result } = observed;
    const checkout = await readWorktreeState(worktree, signal);
    if (result.checked !== checkout.commit || !checkout.worktreeClean) {
      // Rejecting success must not erase the exact owning run's evidence.
      const pending = pendingRun(detail, request, intent, run);
      return (
        pending && {
          ...pending,
          ...checkout,
          rejection: { kind: checkout.worktreeClean ? 'head-mismatch' : 'checkout-dirty' },
        }
      );
    }
    const comparison = await verifiedComparison(
      worktree,
      original,
      intent,
      result.base,
      checkout.commit,
      readMainTip,
      signal
    );
    if (!comparison) {
      const pending = pendingRun(detail, request, intent, run);
      return (
        pending && {
          ...pending,
          ...checkout,
          unexpectedBase: true,
          rejection: { kind: 'comparison-unverified' },
        }
      );
    }
    return {
      base: result.base,
      runId: run.id,
      ordinal: run.ordinal,
      ordinalSource: 'provider',
      commit: checkout.commit,
      accepted: true,
      idle: true,
      worktreeClean: true,
      stageIndex: request.index,
      linked:
        thread.pullRequests?.map((pr) => pr.url) ??
        (requiresPublishedReceipt(request.stage)
          ? await linkedPullRequests(request.threadId, signal)
          : []),
    };
  }

  async function sendCliStage(
    intent: Intent,
    request: StageRequest,
    prompt: string,
    signal: AbortSignal
  ) {
    const help = await sendHelp(signal);
    const key = help.includes('--client-request-id')
      ? ['--client-request-id', `${intent.id}:stage:${request.index}`]
      : [];
    return call(['send', request.threadId, prompt, ...key], signal);
  }

  return {
    sendStage: (original, request) =>
      Effect.gen(function* () {
        const intent = comparisonIntent(original, request);
        const binding = yield* observe(original, request);
        if (!sendBinding(binding, request))
          return yield* Effect.fail(
            new Unavailable({ operation: 'stage-binding-changed', cause: null })
          );
        const policy = yield* ciInstructions;
        yield* Effect.tryPromise({
          try: async (signal) => {
            const activity = await inactive(request.threadId, binding.run?.id ?? null, signal);
            if (activity !== 'idle' && !(request.maintainerResume && settledLineage(activity)))
              throw new T3AdapterError({
                message: 'Owning agent or descendant is not verified idle',
              });
            await verifyDeliveryCheckout(binding.worktree, request, signal);
            const prompt = stagePrompt(intent, request, publicationBase(intent, prBase), policy);
            const send = sendMcp ?? sendCliStage;
            const response = await send(intent, request, prompt, signal);
            z.object({ threadId: z.literal(request.threadId) }).parse(response);
          },
          catch: (cause) => new Unavailable({ operation: 'deliver-stage-uncertain', cause }),
        });
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.t3.send-stage')
      ),
    inspectStage: (original, request, purpose) =>
      Effect.gen(function* () {
        const intent = comparisonIntent(original, request);
        const binding = yield* observe(intent, request);
        if (binding.kind !== 'found' || binding.threadId !== request.threadId) {
          if (purpose || (intent.actionId && request.stage === 'publication' && !request.ciRepair))
            return yield* Effect.fail(
              new Unavailable({ operation: 'inspect-stage-binding', cause: binding.kind })
            );
          return null;
        }
        return yield* Effect.tryPromise({
          try: async (signal) => {
            const stageRun = await readStageRun(binding, intent, request, purpose, signal);
            if (!stageRun) return null;
            const { detail, run } = stageRun;
            const activity = await inactive(request.threadId, run.id, signal);
            // A provider limit stops sends; a purpose read of settled history still applies.
            if (activity === 'idle' || (purpose && settledLineage(activity)))
              return verifyStageReceipt(
                stageRun,
                binding.worktree,
                { original, intent },
                request,
                signal
              );
            if (purpose || activity === 'busy')
              return unsettledRead(purpose, 'Owning thread or descendant is no longer idle');
            const pending = pendingRun(detail, request, intent, run);
            return pendingWorktree(
              pending && { ...pending, idle: false, ...stalledActivity(activity) },
              binding.worktree,
              signal
            );
          },
          catch: (cause) => new Unavailable({ operation: 'inspect-stage', cause }),
        }).pipe(Effect.tapError((error) => Effect.logError(error)));
      }).pipe(Effect.withSpan('factory.t3.inspect-stage')),
  };
}

function stalledActivity(activity: Exclude<LineageActivity, 'idle' | 'busy'>) {
  if (activity === 'waiting') return { waitingForGitHub: true };
  return {
    providerLimited: activity.resetAt === undefined ? {} : { resetAt: activity.resetAt },
    ...(activity.waiting ? { waitingForGitHub: true } : {}),
  };
}

function unsettledRead(purpose: InspectionPurpose, reason: string): null {
  if (purpose) throw new T3AdapterError({ message: reason });
  return null;
}

function scopeStageMessages(
  messages: StageDetail['messages'],
  intent: Intent,
  request: StageRequest,
  manual: FoundBinding['manual'],
  purpose: InspectionPurpose
) {
  if (!purpose && !manual) return messages;
  const instruction = instructionBoundary(messages, intent, request);
  if (purpose && instruction < 0)
    throw new T3AdapterError({
      message: 'The publication instruction is unavailable in T3 history',
    });
  if (!manual) return messages;

  // A manual instruction starts new work within the existing factory stage.
  // Keep the factory boundary while excluding receipts from before that work.
  const message = [...messages]
    .reverse()
    .find((m) => m.role === 'user' && m.runId === manual.runId);
  const position = message ? messages.indexOf(message) : -1;
  if (purpose && position <= instruction)
    throw new T3AdapterError({
      message: 'The manual publication instruction is unavailable in T3 history',
    });
  return [
    ...messages.slice(0, instruction + 1),
    ...(position > instruction ? messages.slice(position) : []),
  ];
}

function isSettledThreadStatus(status: string) {
  return ['idle', 'completed', 'failed', 'interrupted', 'cancelled', 'rolled_back'].includes(
    status
  );
}

function comparisonIntent(intent: Intent, request: StageRequest): Intent {
  return request.acceptedBase ? { ...intent, base: request.acceptedBase } : intent;
}
function completed(thread: StageDetail['thread'], request: StageRequest) {
  return (
    thread.threadId === request.threadId &&
    ['completed', 'idle'].includes(thread.status) &&
    thread.pendingRequestCount === 0 &&
    Boolean(thread.latestRunId)
  );
}
function parseReceipt(text: string) {
  const parsed = receiptSchema.safeParse(responseValue(text));
  return parsed.success ? parsed.data : null;
}
function matchesReceipt(
  result: Extract<z.infer<typeof receiptSchema>, { kind: 'state' }>,
  intent: Intent,
  request: StageRequest
) {
  return (
    result.jobId === intent.id &&
    result.implemented === String(intent.issue) &&
    Object.values(result.checks).every(Boolean) &&
    (request.stage === 'implementation' || result.reviewed === result.checked) &&
    (!requiresPublishedReceipt(request.stage) || result.published === result.checked)
  );
}
function completedReceipt(detail: StageDetail, intent: Intent, request: StageRequest) {
  const { thread, messages } = detail;
  if (!completed(thread, request)) return null;
  const boundary = instructionBoundary(messages, intent, request);
  if (boundary < 0) return null;
  const latest = latestStructured(messages.slice(boundary + 1));
  const result = latest ? parseReceipt(latest.text) : null;
  if (result?.kind !== 'state' || !matchesReceipt(result, intent, request)) return null;
  return { thread, result };
}

function pendingRun(detail: StageDetail, request: StageRequest, intent: Intent, run: ObservedRun) {
  const waitingForGitHub = false;
  if (run.id === request.previousRunId && !waitingForGitHub) return null;
  return {
    runId: run.id,
    ordinal: run.ordinal,
    ordinalSource: 'provider' as const,
    commit: request.commit,
    accepted: false,
    waitingForGitHub,
    stageIndex: request.index,
    idle: true,
    ...pendingResponse(detail.messages, intent, request),
  };
}

function sendBinding(binding: Observation, request: StageRequest): binding is FoundBinding {
  if (
    binding.kind !== 'found' ||
    binding.threadId !== request.threadId ||
    binding.question ||
    binding.status === 'waiting-for-input'
  )
    return false;
  return !request.resume || currentResume(binding, request);
}

function currentResume(binding: FoundBinding, request: StageRequest) {
  return binding.run?.id === request.previousRunId && isSettledThreadStatus(binding.status);
}

function publicationBase(intent: Intent, fallback: string) {
  return intent.prBase ?? fallback;
}

async function verifyDeliveryCheckout(
  worktree: string,
  request: StageRequest,
  signal: AbortSignal
) {
  const head = await worktreeHead(worktree, signal);
  if (
    request.reconciliation ||
    request.handback ||
    (request.resume && request.stage !== 'publication')
  )
    return;
  if (!deliveryHead(head, request) || !(await worktreeIsClean(worktree, signal)))
    throw new T3AdapterError({ message: 'Accepted commit changed before stage delivery' });
}

function deliveryHead(head: string, request: StageRequest) {
  return head === request.commit;
}
async function pendingWorktree(
  pending: ReturnType<typeof pendingRun>,
  worktree: string,
  signal: AbortSignal
) {
  if (!pending) return null;
  return { ...pending, ...(await readWorktreeState(worktree, signal)) };
}

async function readWorktreeState(worktree: string, signal: AbortSignal) {
  const commit = await worktreeHead(worktree, signal);
  const worktreeClean = await worktreeIsClean(worktree, signal);
  return { commit, worktreeClean };
}

async function worktreeHead(worktree: string, signal: AbortSignal) {
  return (await command('git', ['rev-parse', 'HEAD'], worktree, signal)).trim();
}

async function worktreeIsClean(worktree: string, signal: AbortSignal) {
  return !(await command('git', ['status', '--porcelain'], worktree, signal)).trim();
}

function pendingResponse(messages: StageDetail['messages'], intent: Intent, request: StageRequest) {
  const boundary = instructionBoundary(messages, intent, request);
  const message = latestStructured(boundary >= 0 ? messages.slice(boundary + 1) : messages);
  if (!message) return { rejection: { kind: 'response-missing' as const } };
  const value = responseValue(message.text);
  if (value === undefined)
    return { responseObserved: true, rejection: { kind: 'invalid-response' as const } };
  const parsed = receiptSchema.safeParse(value);
  const result = parsed.success ? parsed.data : null;
  const receiptAfterInstruction = boundary >= 0 ? result : null;
  return {
    responseObserved: true,
    rejection: rejectedState(result, boundary, intent, request),
    migrationRequired: receiptAfterInstruction ? false : receiptMigrationRequired(value),
    dependencies:
      receiptAfterInstruction?.kind === 'dependencies' &&
      receiptAfterInstruction.jobId === intent.id
        ? receiptAfterInstruction.requireUnimplementedIssues
        : undefined,
  };
}

function receiptMigrationRequired(value: unknown) {
  const version = z.object({ version: z.unknown().optional() }).safeParse(value);
  return version.success && version.data.version !== 1 ? true : undefined;
}

function rejectedState(
  result: z.infer<typeof receiptSchema> | null,
  boundary: number,
  intent: Intent,
  request: StageRequest
): ReconciliationReason | undefined {
  if (boundary < 0) return { kind: 'instruction-unavailable' };
  if (!result) return { kind: 'invalid-response' };
  if (
    result.jobId !== intent.id ||
    (result.kind === 'state' && result.implemented !== String(intent.issue))
  )
    return { kind: 'receipt-mismatch' };
  if (result.kind !== 'state') return undefined;
  const checks = (['format', 'lint', 'tests', 'crap', 'coverage'] as const).filter(
    (check) => !result.checks[check]
  );
  if (checks.length) return { kind: 'checks-incomplete', checks };
  if (request.stage !== 'implementation' && result.reviewed !== result.checked)
    return { kind: 'review-unverified' };
  if (requiresPublishedReceipt(request.stage) && result.published !== result.checked)
    return { kind: 'publication-unverified' };
  return undefined;
}

function instructionBoundary(
  messages: StageDetail['messages'],
  intent: Intent,
  request: StageRequest
) {
  const instruction = [...messages]
    .reverse()
    .find(
      (m) =>
        m.role === 'user' &&
        m.text.includes(`Factory instruction ${deliveryIdentity(intent, request)}.`)
    );
  return instruction ? messages.indexOf(instruction) : -1;
}
