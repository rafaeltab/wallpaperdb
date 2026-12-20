import { z } from 'zod';
import type { CheckReference, CheckRequirement, GitHub, GraphqlErrorDetail } from '../contract.js';
import { pullRequestNumber } from '../objects/numbers.js';
import type { Requests } from '../transport/requests.js';

type CheckRequirementReads = Pick<GitHub, 'readCheckRequirements'>;

const alias = (index: number) => `check${index}`;

const selection = (index: number) => `
  ${alias(index)}: node(id: $check${index}) {
    __typename
    ... on CheckRun {
      isRequired(pullRequestNumber: $number${index})
    }
    ... on StatusContext {
      isRequired(pullRequestNumber: $number${index})
    }
  }`;

function requirementsDocument(checks: readonly CheckReference[]): string {
  const declarations = checks.map((_, index) => `$check${index}: ID!, $number${index}: Int!`);
  return `query ReadCheckRequirements(${declarations.join(', ')}) {${checks.map((_, index) => selection(index)).join('')}
  rateLimit {
    cost
  }
}`;
}

/** A node that is neither a check run nor a status context is answered without a requirement. */
const node = z.object({ isRequired: z.boolean().optional() }).nullable();

function requirementsSchema(checks: readonly CheckReference[]) {
  return z
    .object(Object.fromEntries(checks.map((_, index) => [alias(index), node])))
    .transform((nodes) =>
      checks.map(
        ({ id, pullRequest }, index): CheckRequirement => ({
          id,
          pullRequest,
          isRequired: nodes[alias(index)]?.isRequired ?? null,
        })
      )
    );
}

/**
 * GitHub answers `null` for a check it does not have and for a check asked about a pull request it
 * does not have, and names either in a `NOT_FOUND` error.
 */
function reportsMissingCheck({ type, path }: GraphqlErrorDetail): boolean {
  if (type !== 'NOT_FOUND' || !path || !/^check\d+$/.test(String(path[0]))) return false;
  return path.length === 1 || (path.length === 2 && path[1] === 'isRequired');
}

function variables(checks: readonly CheckReference[]): Record<string, string | number> {
  return Object.fromEntries(
    checks.flatMap(({ id, pullRequest }, index) => [
      [`check${index}`, id],
      [`number${index}`, pullRequest],
    ])
  );
}

function reference({ id, pullRequest }: CheckReference): CheckReference {
  if (id === '') throw new RangeError('A check id is not empty.');
  return { id, pullRequest: pullRequestNumber(pullRequest) };
}

export function checkRequirementReads(requests: Requests): CheckRequirementReads {
  return {
    async readCheckRequirements(checks, options = {}) {
      if (checks.length === 0) {
        throw new RangeError('Reading check requirements needs at least one check.');
      }
      const wanted = checks.map(reference);
      return requests.graphql(
        requirementsDocument(wanted),
        variables(wanted),
        requirementsSchema(wanted),
        options,
        reportsMissingCheck
      );
    },
  };
}
