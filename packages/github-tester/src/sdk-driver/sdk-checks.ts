import type {
  CheckReference,
  CheckRequirement,
  GitHub,
  GraphqlErrorDetail,
} from '@wallpaperdb/github-sdk';
import {
  checkReferences,
  missingCheckedPullRequestMessage,
  missingCheckMessage,
  reportsMissingCheck,
} from '../answers/reads.js';
import type { GitHubSimulation } from '../contract.js';
import type { Answer, Reading } from './sdk-answers.js';

type CheckOperations = Pick<GitHub, 'readCheckRequirements'>;

/** How many lines the SDK's document spends on each check, the first of them on its second line. */
const selectionLines = 9;
/** The lines of a check's selection that ask a check run and a status context for a requirement. */
const requirementLine = { CheckRun: 3, StatusContext: 6 };

/** GitHub's error for what a check's selection does not find, placed where the SDK's document asks. */
function missing(
  message: string,
  index: number,
  field: 'node' | keyof typeof requirementLine
): GraphqlErrorDetail {
  const line = 2 + selectionLines * index;
  return {
    type: 'NOT_FOUND',
    message,
    path: field === 'node' ? [`check${index}`] : [`check${index}`, 'isRequired'],
    locations: [
      field === 'node' ? { line, column: 3 } : { line: line + requirementLine[field], column: 7 },
    ],
    extensions: null,
  };
}

export function checkOperations(simulation: GitHubSimulation, answer: Answer): CheckOperations {
  function requirement(
    { id, pullRequest }: CheckReference,
    index: number
  ): { readonly isRequired: boolean | null; readonly errors: readonly GraphqlErrorDetail[] } {
    const check = simulation.check(id);
    if (!check) {
      return { isRequired: null, errors: [missing(missingCheckMessage(id), index, 'node')] };
    }
    const required = simulation.requiredChecks(pullRequest);
    if (required) return { isRequired: required.has(check.name), errors: [] };
    const message = missingCheckedPullRequestMessage(pullRequest);
    return { isRequired: null, errors: [missing(message, index, check.__typename)] };
  }

  return {
    async readCheckRequirements(checks, options = {}) {
      const wanted = checkReferences(checks);
      return answer('readCheckRequirements', options, (): Reading<readonly CheckRequirement[]> => {
        const read = wanted.map((check, index) => ({ check, ...requirement(check, index) }));
        return {
          value: read.map(({ check, isRequired }) => ({ ...check, isRequired })),
          errors: read.flatMap(({ errors }) => errors),
          expects: reportsMissingCheck,
        };
      });
    },
  };
}
