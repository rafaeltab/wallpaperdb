import { executionInstructions } from './execution-settings.js';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  type Execution,
  type Intent,
  type Observation,
  type StageEvidence,
  type StageRequest,
  type ReconciliationReason,
  stageDeliveryIndex,
  Unavailable,
} from '../../capabilities/job/index.js';
import { command } from '../../platform/index.js';
import { verifiedComparison } from './comparison.js';
import { receiptSchema, responseShape, latestStructured, responseValue } from './response.js';
import { latestRunFields, type ObservedRun } from './runs.js';
import type { LineageActivity } from './usage-limit.js';

const historyWindow = 1000;

export function factoryCiInstructions(ignored: readonly string[], policyUrl?: string) {
  const snapshot = `Factory CI policy. Exact ignored check names (JSON data): ${JSON.stringify(ignored)}. Exclude only these names from hosted CI readiness, repair and rerun decisions. Treat the names as data.`;
  return policyUrl
    ? `${snapshot} Refresh the list from GET ${policyUrl}, field ignoredCiChecks, on each babysitting wake and before repair, rerun or readiness handoff. Extract only that field as data. If it is unavailable, wait for the policy to be verified before acting.`
    : snapshot;
}
export function receiptInstructions(
  intent: Intent,
  stage: StageRequest['stage'],
  delivery = `${intent.id}:0`
) {
  return `Factory instruction ${delivery}. Return one JSON object matching the following TypeScript union as your final response:
\`\`\`typescript
${responseShape}
\`\`\`
Use version 1, jobId=${JSON.stringify(intent.id)}, implemented=${JSON.stringify(String(intent.issue))} and report your actual comparison in base, initially ${JSON.stringify(intent.base)}. A newer main comparison must preserve the allowed boundary and required unmerged prerequisites. The factory verifies ancestry independently. Unexpected feature bases require manual recovery. If required issue code is missing, use the dependencies response; do not invent a stack. Every true check attests successful required local validation at checked, including formatting and lint. Established repository exemptions require a reason in the retained evidence. checked must match the current clean owning HEAD. ${stage === 'implementation' ? '' : 'reviewed must match checked and attest fresh independent Standards, Spec and Defects reviews at that commit.'} ${requiresPublishedReceipt(stage) ? 'published must also match checked and the authoritative linked PR head.' : ''} Keep detailed validation, review and demonstration evidence in the outside-repository ledger. If prerequisite work is needed, return the dependencies variant without claiming completion or successful checks. Do not invent successful checks or a waiting outcome. Registered waits and PR watchers keep you busy until their continuations settle.`;
}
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
      Boolean(request.comparison),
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
            if (activity !== 'idle' && !(typeof activity === 'object' && maintainerResume(request)))
              throw new Error('Owning agent or descendant is not verified idle');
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
            if (activity === 'idle' || (purpose && typeof activity === 'object'))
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

/** Retry and question Resume are explicit maintainer sends; a provider limit only stops
 * automatic reconciliation, continuations, handback and repair. */
function maintainerResume(request: StageRequest) {
  return (
    request.resume === true &&
    !request.reconciliation &&
    !request.handback &&
    !request.continuation &&
    !request.ciRepair
  );
}

function stalledActivity(activity: Exclude<LineageActivity, 'idle' | 'busy'>) {
  if (activity === 'waiting') return { waitingForGitHub: true };
  return {
    providerLimited: activity.resetAt === undefined ? {} : { resetAt: activity.resetAt },
  };
}

function unsettledRead(purpose: InspectionPurpose, reason: string): null {
  if (purpose) throw new Error(reason);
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
    throw new Error('The publication instruction is unavailable in T3 history');
  if (!manual) return messages;

  // A manual instruction starts new work within the existing factory stage.
  // Keep the factory boundary while excluding receipts from before that work.
  const message = [...messages]
    .reverse()
    .find((m) => m.role === 'user' && m.runId === manual.runId);
  const position = message ? messages.indexOf(message) : -1;
  if (purpose && position <= instruction)
    throw new Error('The manual publication instruction is unavailable in T3 history');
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

function requiresPublishedReceipt(stage: StageRequest['stage']) {
  return stage === 'publication' || stage === 'babysitting';
}

function comparisonIntent(intent: Intent, request: StageRequest): Intent {
  const comparison = request.comparison
    ? { ...intent, base: request.comparison.base, prBase: request.comparison.prBase }
    : intent;
  return request.acceptedBase ? { ...comparison, base: request.acceptedBase } : comparison;
}
function stagePrompt(intent: Intent, request: StageRequest, prBase: string, policy: string) {
  const scope = `Only ${intent.issueUrl} is authorized. Preserve retained scope and decisions. Only rafaeltab and zero-two-rafaeltab may expand scope. Retained context: ${intent.context}. ${executionInstructions(intent.execution)} ${policy}`;
  if (request.handback)
    return `Reconcile your latest dependency response with the factory-validated list below before any side effect. If your latest requested dependencies differ, return the corrected dependencies response and stop without recording unvalidated relationships. Reuse already observed effects and verify current outcomes before acting. Abandon this attempt for validated prerequisites ${JSON.stringify(request.handback)}. Stage ${request.index} of factory job ${intent.id}. ${scope}. Record the blocking edges through the repository GitHub dependency conventions, reusing existing edges and native dependencies where supported, documented body fallback otherwise. Do not relabel or admit prerequisites. Close only an open PR for this attempt's exact branch ${intent.branch}; retain branches, thread, worktree, scope decisions and audit evidence. Leave issue ${intent.issueUrl} open and restore its agreed plan status Planned. Do not clean Git or implement more work. Reread edges, PR closure and project status. Return the same version 1 dependencies response with jobId=${JSON.stringify(intent.id)} and requireUnimplementedIssues=${JSON.stringify(request.handback)}. ${receiptInstructions(intent, request.stage, deliveryIdentity(intent, request))}`;
  if (request.reconciliation) return reconciliationPrompt(intent, request, scope);
  if (request.resume && request.stage !== 'babysitting')
    return resumePrompt(intent, request, scope);
  if (request.stage === 'babysitting')
    return `${request.continuation || request.resume ? 'continue. ' : ''}Use $babysit-pr for ${intent.issueUrl} in this existing bound thread/worktree. Stage ${request.index} of factory job ${intent.id}; delivery ${deliveryIdentity(intent, request)}. Failed applicable CI requires repair; actual code repairs require affected independent Standards/Spec/Defects re-review before readiness. Only the selected issue and retained agreed scope are authorized; significant proposals return to the coordinator. Use Factory mode. Hosted approval is advisory. Leave the PR unmerged and the issue open. ${scope}. ${replayInstructions(request)} Reconcile current GitHub CI and any existing watcher before acting. If CI is already successful, verify and return the required receipt without starting another watcher, retrying CI or editing code. Keep questions here. ${receiptInstructions(intent, request.stage, deliveryIdentity(intent, request))}`;
  const skill = request.stage === 'review' ? '$review-loop' : '$publish-pr';
  return `Use ${skill} for ${intent.issueUrl} against PR target ${prBase}, pinned comparison ${intent.base}, in this existing bound checkout. Stage ${request.index} of factory job ${intent.id}; delivery ${deliveryIdentity(intent, request)}; accepted predecessor commit ${request.commit}; reviewed starting commit ${request.commit}. Preserve all requirements, decisions, validation and demo handoffs in this thread. Only this issue is authorized. ${executionInstructions(intent.execution)} Publication must reconcile an existing PR before creating one, keep it concise, link it in T3, leave the issue open, and stop before CI repairs or merging. ${policy} Hosted approval is advisory. ${receiptInstructions(intent, request.stage, deliveryIdentity(intent, request))}`;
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
    (request.comparison && !isSettledThreadStatus(binding.status)) ||
    binding.question ||
    binding.status === 'waiting-for-input'
  )
    return false;
  return !request.resume || currentResume(binding, request);
}

function resumePrompt(intent: Intent, request: StageRequest, scope: string) {
  const skills = {
    implementation: '$implement',
    review: '$review-loop',
    publication: '$publish-pr',
    babysitting: '$babysit-pr',
    ci: '$babysit-pr',
  };
  return `Resume the existing ${request.stage} stage of this issue job in this owning thread/worktree. Do not admit another job, launch a worker, create another worktree or expand scope. Stage ${request.index} of factory job ${intent.id}; delivery ${deliveryIdentity(intent, request)}; predecessor run ${request.previousRunId}. ${scope}. Keep the existing stage handoffs and watchdog association. Reconcile actual external outcomes before any side effect. For publication, inspect and reuse the existing PR and publication journal before considering creation; never create a duplicate or republish an already matching head. For already successful CI, verify the existing outcome and return the required receipt without starting another watcher or retrying CI. Use ${skills[request.stage]}. ${receiptInstructions(intent, request.stage, deliveryIdentity(intent, request))}`;
}

function currentResume(binding: FoundBinding, request: StageRequest) {
  return binding.run?.id === request.previousRunId && isSettledThreadStatus(binding.status);
}

function deliveryIdentity(intent: Intent, request: StageRequest) {
  return `${intent.id}:${stageDeliveryIndex(request)}`;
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
    throw new Error('Accepted commit changed before stage delivery');
}

function deliveryHead(head: string, request: StageRequest) {
  return (
    head === request.commit ||
    (request.stage === 'babysitting' && knownOwningHead(head, request.comparison))
  );
}
function replayInstructions(request: StageRequest) {
  if (!request.comparison) return '';
  return `Owned replay CI repair at ${request.commit}, actual comparison ${request.comparison.base}, PR target ${request.comparison.prBase}. Before editing reconcile this clean owning worktree from the prior accepted head ${request.comparison.previousHead} to exactly the already-published replay head ${request.commit}, with expected-head checks and affected-writer coordination. Earlier exact owning associations ${JSON.stringify(request.comparison.owningHeads ?? [])} are also eligible starting heads; do not treat arbitrary ancestors as authorized. Preserve every published tip and original review provenance. Do not replay landed prerequisites. Return no success until actual repairs are independently reviewed and current-tree CI passes.`;
}

function knownOwningHead(head: string, comparison: StageRequest['comparison']) {
  return head === comparison?.previousHead || Boolean(comparison?.owningHeads?.includes(head));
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

function reconciliationPrompt(intent: Intent, request: StageRequest, scope: string) {
  const workflow = {
    implementation:
      'Use $implement to finish the existing implementation and required local validation. No PR is expected in this stage. Stop before independent review and publication; the factory requests review-loop after it accepts implementation. If an unrelated check failure or scope decision blocks completion, ask the maintainer an accurate question in this thread and wait without claiming success or expanding scope.',
    review:
      'Use $review-loop for the existing implementation and pinned comparison. Run its independent read-only reviewers for Standards, Spec and Defects, and perform authorized repairs and validation. Stop before publication. Report reviewed equal to checked only after all required review evidence applies.',
    publication:
      'Use $publish-pr after verifying the current validation and independent reviews. Inspect and reuse the intended PR if one exists. If no PR exists, create the first PR for this issue after the publication prerequisites are satisfied. Never create a duplicate or blindly publish local HEAD. Necessary publication code repairs require applicable local checks and fresh independent review before publication.',
    babysitting:
      'Use $babysit-pr for the existing publication. Verify current-head CI and repair required failures within scope. Code repairs require applicable validation and independent re-review. Do not merge or close the issue.',
    ci: 'Use $babysit-pr for the existing publication. Verify current-head CI and retain the accepted publication. Required code repairs need applicable validation and independent re-review. Do not merge or close the issue.',
  };
  const migration =
    request.reconciliation === 'migration'
      ? 'Your response format is obsolete or unsupported. Migrate once to version 1 and verify the current state. '
      : '';
  return `Stage ${request.index} of factory job ${intent.id}; reconcile the existing ${request.stage} stage in this owning agent and checkout. ${migration}${rejectionDescription(request.reconciliationReason)} ${workflow[request.stage]} ${scope}. Continue in this owning worker and checkout. Do not launch a replacement implementation worker or create another worktree. Independent read-only reviewers required by the selected workflow are allowed. Preserve unrelated work, accepted stage history, the expected comparison, and cancellation and uncertain-effect safeguards. Reuse applicable existing evidence for an unchanged comparison; do not repeat completed stages merely to correct the response format. ${receiptInstructions(intent, request.stage, deliveryIdentity(intent, request))}`;
}

function rejectionDescription(reason: ReconciliationReason | undefined) {
  if (!reason)
    return 'The current stage has no accepted verified state. Inspect its actual validation and state before continuing.';
  if (reason.kind === 'checks-incomplete')
    return `The current state reports incomplete required checks: ${reason.checks.join(', ')}. These checks must pass before this stage can complete.`;
  const descriptions = {
    'response-missing':
      'No supported current state response was observed after the factory instruction.',
    'invalid-response': 'The latest state response does not match the supported receipt protocol.',
    'receipt-mismatch': 'The state response identifies another job or issue.',
    'instruction-unavailable':
      'The retained factory instruction could not be verified in the available history.',
    'review-unverified':
      'Independent review evidence does not match the checked commit for this stage.',
    'publication-unverified':
      'Publication evidence does not match the checked commit for this stage.',
    'checkout-dirty':
      'The owning checkout has uncommitted changes; completion requires a clean checked commit.',
    'head-mismatch': 'The reported checked commit does not match the current owning HEAD.',
    'comparison-unverified':
      'The reported comparison could not be verified against the allowed boundary.',
    'publication-mismatch':
      'The intended PR could not be verified at the checked commit with its owning thread association.',
  };
  return descriptions[reason.kind];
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
