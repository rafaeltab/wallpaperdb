import type { McpAuthorization } from './mcp-credential.js';
import { prepareExecution, observeExecutionSettings } from './execution-settings.js';
import { requestNotAccepted } from './request-outcome.js';
import type { ExecutionSettings } from '@wallpaperdb/factory-capabilities/job';
import { T3AdapterError } from './errors.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { maximumPlannerPromptChars, plannerMessage } from './planner-message.js';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  planningInputIdentity,
  type IPlanner,
  type AutomaticDeadlineFailure,
} from '@wallpaperdb/factory-capabilities/plan';
import { Unavailable, executionProvider } from '@wallpaperdb/factory-capabilities/job';
import { plannerState } from './planner-state.js';
import { command, proposedActionSchema, type Executable } from '@wallpaperdb/factory-platform';
import { mcpCall } from './questions.js';
class ModelDeadline extends Error {}
type PlannerInput = Parameters<IPlanner['propose']>[0];
type PlannerAttempt = Parameters<IPlanner['propose']>[1];
const numbers = z.array(z.number().int().positive().safe()).max(1000);
const reason = z.string().min(1).max(16000);
const proposalSchema = z
  .object({
    requestId: z.string(),
    additions: z.array(proposedActionSchema).max(1000).optional(),
    selected: z
      .array(
        z
          .object({
            issue: z.number().int().positive().safe(),
            reason,
            includeCodeFromIssues: numbers,
          })
          .strict()
      )
      .max(1000),
    deferred: z
      .array(z.object({ issue: z.number().int().positive().safe(), reason }).strict())
      .max(1000),
  })
  .strict();
export function t3Planner(config: {
  binary: Executable;
  project: string;
  projectId: string;
  stateDirectory: string;
  readExecution?: () => Promise<ExecutionSettings | undefined>;
  mcpEndpoint?: string;
  mcpAuthorization?: McpAuthorization;
  automaticPolicy?: {
    mayLaunch(): Promise<boolean>;
    failed(failure: AutomaticDeadlineFailure): Promise<void>;
  };
}): IPlanner & { reconcile(): Effect.Effect<void, Unavailable> } {
  const call = async (args: string[], signal: AbortSignal, input?: string) =>
    JSON.parse(
      await command(
        config.binary,
        ['thread', ...args, '--json'],
        config.project,
        signal,
        undefined,
        input
      )
    );
  const journal = plannerState(config.stateDirectory);
  let busy = false;
  let reconciling = false;
  let reconciliation = Promise.resolve();
  const startReconciliation = () => {
    reconciling = true;
    let complete: (() => void) | undefined;
    reconciliation = new Promise<void>((resolve) => {
      complete = resolve;
    });
    return () => {
      reconciling = false;
      complete?.();
    };
  };
  const waitForReconciliation = async (signal: AbortSignal) => {
    if (!reconciling) return;
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      void reconciliation.then(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      });
    });
    signal.throwIfAborted();
  };
  let needsRecovery = true;
  const terminal = (status: string) =>
    ['idle', 'completed', 'interrupted', 'failed', 'cancelled'].includes(status);
  const successfulStatus = (status: string) => ['completed', 'idle'].includes(status);
  const observedRuns = new Map<string, string>();
  const observe = async (
    run: { threadId: string; runId: string },
    signal: AbortSignal,
    execution?: ExecutionSettings
  ) => {
    const detail = z
      .object({
        thread: z.object({
          threadId: z.literal(run.threadId),
          latestRunId: z.string().min(1),
          status: z.string(),
          settled: z.boolean().optional(),
          providerInstanceId: z.literal(executionProvider(execution)),
          model: z.literal(execution?.model ?? 'gpt-6.1-sol'),
        }),
        messages: z.array(
          z.object({ role: z.string(), runId: z.string().optional(), text: z.string() })
        ),
      })
      .parse(await call(['show', run.threadId, '--messages', '20'], signal));
    observedRuns.set(detail.thread.threadId, detail.thread.latestRunId);
    return {
      ...detail,
      observedExecution: execution
        ? await observeExecutionSettings(config, run.threadId, execution, signal)
        : undefined,
    };
  };
  type Record = Awaited<ReturnType<typeof journal.save>>;
  type BoundRun = NonNullable<Record['run']>;
  type Observation = Awaited<ReturnType<typeof observe>>;
  const reportDeadline = async (record: Record) => {
    if (
      !record.automatic ||
      !config.automaticPolicy ||
      record.attemptStartedAt === undefined ||
      record.modelHandedOffAt === undefined ||
      record.deadline === undefined
    )
      return;
    const failedAt = Date.now();
    await config.automaticPolicy.failed({
      attemptId: record.requestId,
      code: 'model-deadline',
      message: 'Automatic planning did not complete within its model deadline.',
      attemptStartedAt: record.attemptStartedAt,
      modelHandedOffAt: record.modelHandedOffAt,
      deadline: record.deadline,
      failedAt,
      attemptElapsedMs: failedAt - record.attemptStartedAt,
      modelElapsedMs: failedAt - record.modelHandedOffAt,
      threadId: record.run?.threadId ?? null,
      runId: record.run?.runId ?? null,
    });
  };
  const ownershipOf = (record: Record) => {
    const { input: _input, inputIdentity: _identity, ...ownership } = record;
    return ownership;
  };
  const interrupt = (run: { threadId: string; runId: string }, signal: AbortSignal) =>
    mcpCall(
      config,
      't3_thread_interrupt',
      { threadId: run.threadId, runId: run.runId, reason: 'Factory model deadline exceeded' },
      signal
    );
  const terminalAt = async (record: Record, detail: Observation, signal: AbortSignal) => {
    if (record.deadline === undefined) return undefined;
    const evidence = z
      .object({
        thread: z.object({
          threadId: z.literal(detail.thread.threadId),
          latestRunId: z.literal(detail.thread.latestRunId),
        }),
        recentRuns: z.array(
          z.object({ runId: z.string(), completedAt: z.string().datetime().nullable() })
        ),
      })
      .parse(
        await mcpCall(
          config,
          't3_thread_read',
          { threadId: detail.thread.threadId, runLimit: 1, limit: 1, maxCharsPerItem: 1 },
          signal
        )
      );
    const finished = evidence.recentRuns.find(
      (run) => run.runId === detail.thread.latestRunId
    )?.completedAt;
    if (!finished) return undefined;
    const at = Date.parse(finished);
    return at >= (record.modelHandedOffAt ?? record.deadline - 600000) ? at : undefined;
  };
  const observeBeforeDeadline = async (
    run: BoundRun,
    deadline: number,
    execution: ExecutionSettings | undefined,
    signal: AbortSignal
  ) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    const timeout = AbortSignal.timeout(remaining);
    try {
      const detail = await observe(run, AbortSignal.any([signal, timeout]), execution);
      if (terminal(detail.thread.status) || Date.now() < deadline) return detail;
    } catch (cause) {
      if (signal.aborted || !timeout.aborted) throw cause;
    }
    return undefined;
  };
  const observeAfterDeadline = async (
    record: Record,
    run: BoundRun,
    deadline: number,
    signal: AbortSignal
  ) => {
    // Request interruption before another potentially slow observation. An acknowledgement
    // alone never releases ownership, and a lost response still permits terminal evidence.
    let interruptionFailure: unknown;
    try {
      await interrupt(
        { threadId: run.threadId, runId: observedRuns.get(run.threadId) ?? run.runId },
        signal
      );
    } catch (cause) {
      interruptionFailure = cause;
    }
    const detail = await observe(run, signal, record.execution);
    if (successfulStatus(detail.thread.status)) return detail;
    if (terminal(detail.thread.status)) {
      const at = await terminalAt(record, detail, signal);
      // A late observation is not proof of a late run. Unknown terminal timing
      // remains a provider failure and cannot advance the model timeout counter.
      if (at === undefined || at <= deadline) return detail;
    }
    await reportDeadline(record);
    if (terminal(detail.thread.status)) return detail;
    throw new ModelDeadline(
      interruptionFailure
        ? 'Model deadline exceeded; interruption is unconfirmed'
        : 'Model deadline exceeded',
      { cause: interruptionFailure }
    );
  };
  const observeOwned = async (record: Record, signal: AbortSignal) => {
    const { run, deadline, execution } = record;
    if (!run || deadline === undefined)
      throw new T3AdapterError({ message: 'Missing durable model ownership' });
    // Confirmed completion and settlement have their own provider budgets.
    if (record.phase === 'succeeded' || record.phase === 'failed')
      return observe(run, signal, execution);
    const detail = await observeBeforeDeadline(run, deadline, execution, signal);
    return detail ?? observeAfterDeadline(record, run, deadline, signal);
  };
  const confirmedCompletionTime = async (
    record: Record,
    detail: Observation,
    now: number,
    signal: AbortSignal
  ) => {
    if (record.completedAt !== undefined || record.deadline === undefined)
      return record.completedAt;
    if (now < record.deadline) return now;
    // Observation/cleanup latency is not model execution time. Use exact run evidence.
    const at = await terminalAt(record, detail, signal);
    if (at === undefined) return undefined;
    if (at <= record.deadline) return at;
    await reportDeadline(record);
    return undefined;
  };
  const settlePlannerThread = async (
    detail: Observation,
    execution: ExecutionSettings | undefined,
    signal: AbortSignal
  ) => {
    await mcpCall(
      config,
      't3_thread_organize',
      { action: 'settle', threadId: detail.thread.threadId },
      signal
    );
    const settled = await observe(
      { threadId: detail.thread.threadId, runId: detail.thread.latestRunId },
      signal,
      execution
    );
    if (!settled.thread.settled)
      throw new T3AdapterError({ message: 'Planner thread settlement is not confirmed' });
  };
  const recordTerminalObservation = async (
    record: Record,
    detail: Observation,
    successful: boolean,
    completedAt: number | undefined
  ) => {
    const phase = successful ? 'succeeded' : 'failed';
    if (record.phase === phase && record.completedAt === completedAt && record.retired === false)
      return record;
    return journal.save({
      ...record,
      revision: record.revision + 1,
      retired: false,
      phase,
      completedAt,
      observedExecution: detail.observedExecution,
    });
  };
  const finish = async (
    record: Record,
    detail: Observation,
    signal: AbortSignal,
    consume = true
  ) => {
    if (record.retired && record.settled) return record;
    const successful = successfulStatus(detail.thread.status);
    const now = Date.now();
    const completedAt = successful
      ? await confirmedCompletionTime(record, detail, now, signal)
      : record.completedAt;
    const completed = await recordTerminalObservation(record, detail, successful, completedAt);
    // Cleanup failure retains this exact completed run, rather than launching a replacement.
    if (!detail.thread.settled) await settlePlannerThread(detail, record.execution, signal);
    // Background cleanup does not consume an undelivered timely proposal. The next
    // matching foreground request must still recover it for fresh validation.
    const retired = record.retired === true || consume || !successful || completedAt === undefined;
    const result =
      completed.retired === retired && completed.settled
        ? completed
        : await journal.save({
            ...completed,
            revision: completed.revision + 1,
            retired,
            settled: true,
          });
    needsRecovery = false;
    return result;
  };
  const matchesInput = (previous: Record, input: PlannerInput) =>
    (previous.inputIdentity ?? previous.input) ===
    (previous.inputIdentity ? planningInputIdentity(input) : JSON.stringify(input));
  const recoverBoundRequest = async (
    previous: Record,
    input: PlannerInput,
    signal: AbortSignal
  ) => {
    if (matchesInput(previous, input)) return await poll(previous, signal);
    // Changed requirements invalidate the proposal, not the exact run's ownership.
    // Reconcile and settle that run before authorizing a fresh automatic request.
    const detail = await observeOwned(previous, signal);
    if (!terminal(detail.thread.status))
      throw new T3AdapterError({
        message: 'Previous bound planner remains outstanding after inputs changed',
      });
    await finish(previous, detail, signal);
    return { kind: 'stale' as const };
  };
  const recoverOutstandingRequest = async (
    previous: Record,
    input: PlannerInput,
    signal: AbortSignal
  ) => {
    if (!previous.run)
      throw new T3AdapterError({
        message: 'Planner launch is uncertain; operator reconciliation required',
      });
    const detail = await observeOwned(previous, signal);
    if (!terminal(detail.thread.status))
      throw new T3AdapterError({ message: 'Previous advisory planner is still outstanding' });
    const completed = await finish(previous, detail, signal);
    if (
      matchesInput(previous, input) &&
      completed.completedAt !== undefined &&
      successfulStatus(detail.thread.status)
    )
      return translateProposal(detail.messages, previous.requestId);
    return undefined;
  };
  const recover = async (input: PlannerInput, signal: AbortSignal, requestId?: string) => {
    const previous = await journal.read();
    if (!previous) return undefined;
    if (requestId === previous.requestId && previous.run)
      return recoverBoundRequest(previous, input, signal);
    if (!previous.retired) return recoverOutstandingRequest(previous, input, signal);
    return undefined;
  };
  const poll = async (bound: Awaited<ReturnType<typeof journal.save>>, signal: AbortSignal) => {
    if (bound.deadline === undefined)
      throw new T3AdapterError({ message: 'Missing durable model deadline' });
    for (;;) {
      const detail = await observeOwned(bound, signal);
      if (terminal(detail.thread.status)) {
        const completed = await finish(bound, detail, signal);
        if (successfulStatus(detail.thread.status)) {
          if (completed.completedAt === undefined)
            throw new ModelDeadline('Model deadline exceeded');
          return translateProposal(detail.messages, bound.requestId);
        }
        throw new T3AdapterError({ message: 'Planner did not complete' });
      }
      if (!['preparing', 'queued', 'starting', 'running'].includes(detail.thread.status))
        throw new T3AdapterError({ message: 'Planner did not complete' });
      await setTimeout(Math.max(1, Math.min(1000, bound.deadline - Date.now())), undefined, {
        signal,
      });
    }
  };
  const hasPreparedBoundRequest = async (attempt: NonNullable<PlannerAttempt>) => {
    const previous = await journal.read();
    // Acquisition already ended for this bound request, even if background
    // reconciliation must settle before we can observe its result.
    return Boolean(previous?.run && previous.requestId === attempt.requestId);
  };
  const preparePrompt = async (input: PlannerInput, requestId: string, revision: number) => {
    const prompt = plannerMessage(input, requestId);
    await mkdir(config.stateDirectory, { recursive: true });
    await writeFile(
      join(config.stateDirectory, `planner-message-${encodeURIComponent(requestId)}.txt`),
      prompt,
      { mode: 0o600 }
    );
    if (prompt.length <= maximumPlannerPromptChars) return prompt;
    await journal.save({
      revision,
      requestId,
      input: JSON.stringify(input),
      inputIdentity: planningInputIdentity(input),
      retired: true,
      phase: 'failed',
      detail: `Planner message has ${prompt.length} characters; T3 maximum is ${maximumPlannerPromptChars}. No launch claimed.`,
    });
    throw new T3AdapterError({
      message: `Planner message exceeds T3 maximum ${maximumPlannerPromptChars} characters`,
    });
  };
  const preparePlannerLaunch = async (
    input: PlannerInput,
    attempt: PlannerAttempt,
    signal: AbortSignal
  ) => {
    const requestId = attempt?.requestId ?? randomUUID();
    const current = await journal.read();
    if (current && !current.retired)
      throw new T3AdapterError({ message: 'Planner state changed concurrently' });
    const revision = (current?.revision ?? -1) + 1;
    const prompt = await preparePrompt(input, requestId, revision);
    const execution = await config.readExecution?.();
    const launch = await prepareExecution(
      config,
      {
        title: `Factory ${attempt?.automatic ? 'automatic plan' : 'plan preview'} ${requestId}`,
        message: prompt,
      },
      execution,
      signal
    );
    return { requestId, revision, execution, launch };
  };
  const bindPlannerLaunch = async (
    intent: Record,
    launch: Awaited<ReturnType<typeof prepareExecution>>
  ) => {
    let launched: { threadId: string; projectId: string; runId: string };
    try {
      launched = z
        .object({
          threadId: z.string().min(1),
          projectId: z.literal(config.projectId),
          runId: z.string().min(1),
        })
        .parse(await launch());
    } catch (cause) {
      // Only proof that T3 never acted on the request retires the attempt.
      const notAccepted = requestNotAccepted(cause);
      await journal.save({
        ...intent,
        revision: intent.revision + 1,
        retired: notAccepted !== undefined,
        phase: notAccepted === undefined ? 'uncertain' : 'failed',
        detail:
          notAccepted === undefined
            ? 'Launch response unavailable. Operator reconciliation required.'
            : `${notAccepted}. No worker started.`,
      });
      throw cause;
    }
    return journal.save({
      ...intent,
      revision: intent.revision + 1,
      run: launched,
      phase: 'running',
    });
  };
  const commitPlannerLaunch = async (
    input: PlannerInput,
    attempt: PlannerAttempt,
    prepared: Awaited<ReturnType<typeof preparePlannerLaunch>>
  ) => {
    const { requestId, revision, execution, launch } = prepared;
    const handedOffAt = Date.now();
    const intent = await journal.save({
      revision,
      requestId,
      input: JSON.stringify(input),
      inputIdentity: planningInputIdentity(input),
      automatic: attempt?.automatic,
      attemptStartedAt: attempt?.attemptStartedAt ?? handedOffAt,
      modelHandedOffAt: handedOffAt,
      deadline: Math.min(attempt?.deadline ?? Infinity, handedOffAt + 600000),
      phase: 'launch-intent',
      execution,
    });
    needsRecovery = true;
    return bindPlannerLaunch(intent, launch);
  };
  const reconcileOwnership = async (previous: Record, signal: AbortSignal) => {
    const finishReconciliation = startReconciliation();
    let failure: Unavailable | undefined;
    try {
      const detail = await observeOwned(previous, signal);
      if (terminal(detail.thread.status)) {
        const next = await finish(previous, detail, signal);
        return { ownership: ownershipOf(next) };
      }
    } catch (cause) {
      if (!(cause instanceof ModelDeadline)) throw cause;
      failure = new Unavailable({ operation: 'model-deadline', cause });
    } finally {
      finishReconciliation();
    }
    return { ownership: ownershipOf(previous), failure };
  };
  return {
    reconcile: () =>
      Effect.tryPromise({
        try: async (signal) => {
          if (busy || reconciling || !needsRecovery) return;
          const finishReconciliation = startReconciliation();
          try {
            const previous = await journal.read();
            if (!previous || previous.settled || !previous.run) {
              needsRecovery = false;
              return;
            }
            const detail = await observeOwned(previous, signal);
            if (terminal(detail.thread.status)) await finish(previous, detail, signal, false);
          } finally {
            finishReconciliation();
          }
        },
        catch: (cause) => new Unavailable({ operation: 'planner-recovery', cause }),
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.t3.planner.recovery')
      ),
    ownership: (reconcile = true, requestId) =>
      Effect.tryPromise({
        try: async (signal) => {
          const previous = await journal.read(requestId);
          if (!previous) return { ownership: undefined, failure: undefined };
          if (
            reconcile &&
            !requestId &&
            previous.run &&
            (!previous.settled || !previous.retired) &&
            !busy &&
            !reconciling
          )
            return reconcileOwnership(previous, signal);
          return { ownership: ownershipOf(previous), failure: undefined };
        },
        catch: (cause) => new Unavailable({ operation: 'planner-observation', cause }),
      }).pipe(
        Effect.tap((result) => (result.failure ? Effect.logError(result.failure) : Effect.void)),
        Effect.map((result) => result.ownership),
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.t3.planner.ownership')
      ),
    propose: (input, attempt) => {
      const toUnavailable = (cause: unknown) =>
        new Unavailable({
          operation: cause instanceof ModelDeadline ? 'model-deadline' : 'planner-proposal',
          cause,
        });
      const step = <A>(work: (signal: AbortSignal) => Promise<A>) =>
        Effect.callback<A, Unavailable>((resume, signal) => {
          let pending: Promise<A>;
          try {
            pending = work(signal);
          } catch (cause) {
            resume(Effect.fail(toUnavailable(cause)));
            return;
          }
          const settled = pending.then(
            (value) => resume(Effect.succeed(value)),
            (cause) => resume(Effect.fail(toUnavailable(cause)))
          );
          // Cooperative abort: keep `busy` locked until in-flight journal/launch promises settle.
          return Effect.promise(() => settled);
        });
      return Effect.gen(function* () {
        if (busy)
          return yield* Effect.fail(
            new Unavailable({
              operation: 'planner-proposal',
              cause: new T3AdapterError({ message: 'Planner request already in progress' }),
            })
          );
        busy = true;
        return yield* Effect.gen(function* () {
          if (attempt?.prepared && (yield* step(() => hasPreparedBoundRequest(attempt))))
            yield* attempt.prepared;
          yield* step((signal) => waitForReconciliation(signal));
          const recovered = yield* step((signal) => recover(input, signal, attempt?.requestId));
          if (recovered) return recovered;
          const automaticPolicy = config.automaticPolicy;
          if (
            attempt?.automatic &&
            automaticPolicy &&
            !(yield* step(() => automaticPolicy.mayLaunch()))
          )
            return { kind: 'paused' as const };
          const preparedLaunch = yield* step((signal) =>
            preparePlannerLaunch(input, attempt, signal)
          );
          if (attempt?.prepared) yield* attempt.prepared;
          const bound = yield* step(() => commitPlannerLaunch(input, attempt, preparedLaunch));
          return yield* step((signal) => poll(bound, signal));
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              busy = false;
            })
          )
        );
      }).pipe(
        Effect.tapError((error) => Effect.logError(error)),
        Effect.withSpan('factory.t3.plan')
      );
    },
  };
}

function translateProposal(
  messages: readonly { role: string; runId?: string; text: string }[],
  requestId: string
) {
  const final = messages.filter((m) => m.role !== 'system').at(-1);
  if (final?.role !== 'assistant')
    throw new T3AdapterError({ message: 'Missing planner response' });
  const proposal = proposalSchema.parse(JSON.parse(final?.text ?? 'null'));
  if (proposal.requestId !== requestId)
    throw new T3AdapterError({ message: 'Planner request mismatch' });
  return {
    selected: proposal.selected,
    deferred: proposal.deferred,
    additions: proposal.additions,
  };
}
