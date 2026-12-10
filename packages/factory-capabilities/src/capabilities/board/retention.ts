import type { BoardSnapshot, Fact, Readiness, Relationship } from './contract/model.js';
import { entity, version } from './values.js';
export function retainFact<T>(before: Fact<T> | undefined, after: Fact<T>): Fact<T> {
  return before?.state === 'known' &&
    after.state === 'known' &&
    before.sourceId === after.sourceId &&
    version(before.value) === version(after.value)
    ? before
    : after;
}
function readiness(before: Readiness | undefined, after: Readiness): Readiness {
  return before &&
    (before.state === 'ready' || before.state === 'landed') &&
    (after.state === 'ready' || after.state === 'landed') &&
    before.state === after.state &&
    version(before.comparison) === version(after.comparison)
    ? before
    : after;
}
/** Reconfirmation updates shared sources. Facts retain their last changed payload. */
export function retainFacts(before: BoardSnapshot, after: BoardSnapshot): BoardSnapshot {
  const prior = before.entities,
    next = after.entities;
  return {
    ...after,
    entities: {
      ...next,
      issues: Object.fromEntries(
        Object.values(next.issues).map((issue) => {
          const { metadata, project } = prior.issues[issue.id] ?? {};
          return [
            issue.id,
            entity({
              ...issue,
              metadata: retainFact(metadata, issue.metadata),
              project: retainFact(project, issue.project),
            }),
          ];
        })
      ),
      pullRequests: Object.fromEntries(
        Object.values(next.pullRequests).map((pull) => {
          const {
            metadata,
            checks,
            reviews,
            readiness: priorReadiness,
          } = prior.pullRequests[pull.id] ?? {};
          return [
            pull.id,
            entity({
              ...pull,
              metadata: retainFact(metadata, pull.metadata),
              checks: retainFact(checks, pull.checks),
              reviews: retainFact(reviews, pull.reviews),
              readiness: readiness(priorReadiness, pull.readiness),
            }),
          ];
        })
      ),
      threads: Object.fromEntries(
        Object.values(next.threads).map((t) => [
          t.id,
          entity({ ...t, metadata: retainFact(prior.threads[t.id]?.metadata, t.metadata) }),
        ])
      ),
      jobs: Object.fromEntries(
        Object.values(next.jobs).map((j) => [
          j.id,
          entity({ ...j, execution: retainFact(prior.jobs[j.id]?.execution, j.execution) }),
        ])
      ),
      relationships: Object.fromEntries(
        Object.values(next.relationships).map((r) => [
          r.id,
          retainRelationship(prior.relationships[r.id], r),
        ])
      ),
      stacks: Object.fromEntries(
        Object.values(next.stacks).map((s) => [
          s.id,
          entity({ ...s, evidence: retainFact(prior.stacks[s.id]?.evidence, s.evidence) }),
        ])
      ),
    },
  };
}

function retainRelationship(before: Relationship | undefined, after: Relationship): Relationship {
  switch (after.kind) {
    case 'parent':
    case 'prerequisite':
      return entity({
        ...after,
        evidence: retainFact(
          before?.kind === after.kind ? before.evidence : undefined,
          after.evidence
        ),
      });
    case 'issue-pr':
      return entity({
        ...after,
        evidence: retainFact(
          before?.kind === 'issue-pr' ? before.evidence : undefined,
          after.evidence
        ),
      });
    case 'pr-base':
      return entity({
        ...after,
        evidence: retainFact(
          before?.kind === 'pr-base' ? before.evidence : undefined,
          after.evidence
        ),
      });
  }
}
