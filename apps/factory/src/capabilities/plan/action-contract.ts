/** A plan names existing, CI-eligible code by its exact published comparison. */
export type ImplementationBase =
  | { readonly kind: 'main' }
  | {
      readonly kind: 'pr';
      readonly issue: number;
      readonly pr: number;
      readonly head: string;
      /** Other issue code that must already be contained in this exact head. */
      readonly includes?: readonly number[];
    };

export interface ImplementationAction {
  readonly id: string;
  readonly kind: 'implement';
  readonly issue: number;
  readonly reason: string;
  readonly dependsOn: readonly string[];
  readonly base: ImplementationBase;
}

export type ProposedAction = ImplementationAction;

export interface PublishedActionResult {
  readonly kind: 'published-pr';
  readonly pr: number;
  readonly url: string;
  readonly head: string;
}

export type ActionRecord = { readonly action: ProposedAction } & (
  | { readonly state: 'queued' | 'running' }
  | { readonly state: 'published'; readonly result: PublishedActionResult }
  | { readonly state: 'failed'; readonly reason: string }
);

export const includedIssues = (action: ImplementationAction): readonly number[] =>
  action.base.kind === 'pr' ? [action.base.issue, ...(action.base.includes ?? [])] : [];

export function matchesImplementationBase(
  expected: ImplementationBase,
  prerequisite: { base: string; prBase: string; pullRequest?: number },
  main: string
) {
  return expected.kind === 'main'
    ? prerequisite.base === main && prerequisite.prBase === 'main'
    : prerequisite.base === expected.head &&
        prerequisite.pullRequest === expected.pr &&
        prerequisite.prBase !== 'main';
}
