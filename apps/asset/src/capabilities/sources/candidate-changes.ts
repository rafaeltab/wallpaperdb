import type { CommandContext, Owner } from '../lifecycle/index.js';
import type {
  Candidate,
  CandidateIntent,
  SourceFacts,
  SourceOutcome,
  SourcePolicy,
  SourceState,
  SourceStorePort,
} from './contract.js';

export const unavailable = { kind: 'unavailable' } as const;
export const reject = (reason: string): SourceOutcome => ({ kind: 'rejected', reason });
export const result = (candidate: Candidate): SourceOutcome => ({
  kind: 'candidate',
  candidate: structuredClone(candidate),
});
/** Ends a candidate that can never become a Source, which also reclaims its bytes. */
export function refuse(candidate: Candidate, reason: string): SourceOutcome {
  candidate.status = 'rejected';
  candidate.reason = reason;
  return result(candidate);
}
export const owns = (owner: Owner, state: SourceState | null): state is SourceState =>
  !!state &&
  owner.namespace === state.asset.owner.namespace &&
  owner.subject === state.asset.owner.subject;
export const sameIntent = (a: CandidateIntent, b: CandidateIntent) =>
  a.operation === b.operation &&
  a.expectedSourceSetRevision === b.expectedSourceSetRevision &&
  a.targetSourceId === b.targetSourceId;
const nonterminal = (candidate: Candidate) =>
  !['accepted', 'rejected', 'cancelled'].includes(candidate.status);

export function policyRejection(facts: SourceFacts, policy: SourcePolicy): string | undefined {
  const p = policy.admission;
  if (!p.sourceModels.includes(facts.model)) return 'unsupported-source-model';
  if (facts.byteLength > p.maxBytes) return 'encoded-size-limit';
  if (
    facts.width < 1 ||
    facts.height < 1 ||
    facts.width > p.maxAxis ||
    facts.height > p.maxAxis ||
    facts.width * facts.height > p.maxPixels
  )
    return 'geometry-limit';
  if (p.squareSize && (facts.width !== p.squareSize || facts.height !== p.squareSize))
    return 'noncanonical-picture';
  return undefined;
}

type Selection = Parameters<SourceStorePort['transact']>[3];

/** Changes to an Owner's candidates. Anything the Owner may not touch is `unavailable`. */
export function candidateChanges(store: SourceStorePort) {
  const modify = (
    owner: Owner,
    assetId: string,
    revision: string | null,
    change: (state: SourceState) => SourceOutcome,
    context?: CommandContext,
    selection?: Selection
  ) =>
    store.transact<SourceOutcome>(
      assetId,
      revision,
      (state) => ({
        state,
        result: owns(owner, state) ? change(state) : unavailable,
        cleanupContext: context,
      }),
      selection
    );
  const candidate = (
    owner: Owner,
    assetId: string,
    id: string,
    change: (state: SourceState, candidate: Candidate) => SourceOutcome,
    revision: string | null = null,
    context?: CommandContext
  ) =>
    modify(
      owner,
      assetId,
      revision,
      (state) => {
        const found = state.candidates.find((c) => c.candidateId === id);
        if (!found) return unavailable;
        const wasPending = nonterminal(found);
        const outcome = change(state, found);
        if (wasPending && !nonterminal(found)) state.nonterminalCandidateCount--;
        return outcome;
      },
      context,
      { candidateId: id }
    );
  /** The policy of the Asset's type, or nothing when the Asset or its type is gone. */
  const policyOf = (assetId: string, types: Readonly<Record<string, SourcePolicy>>) =>
    store.transact(assetId, null, (state) => ({
      state,
      result: state ? types[state.asset.assetType] : undefined,
    }));
  return { modify, candidate, policyOf };
}
export type CandidateChanges = ReturnType<typeof candidateChanges>;
