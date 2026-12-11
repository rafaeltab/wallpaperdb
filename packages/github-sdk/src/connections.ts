import { z } from 'zod';
import { count } from './scalars.js';

/** Marks a schema issue that means GitHub held more than the read returned. */
const incomplete = { incomplete: true };

export function reportsIncompleteRead(issue: z.ZodIssue): boolean {
  return issue.code === 'custom' && issue.params?.incomplete === true;
}

export function reportIncomplete(
  context: z.RefinementCtx,
  message: string,
  path: readonly (string | number)[] = []
): void {
  context.addIssue({ code: 'custom', message, path: [...path], params: incomplete });
}

/**
 * Decodes a connection that was selected with its nodes and `pageInfo { hasNextPage }` into the
 * list of its nodes. A connection with a further page is an incomplete read, never a shorter list.
 */
export function completeConnection<Node extends z.ZodTypeAny>(node: Node) {
  return z
    .object({ nodes: z.array(node), pageInfo: z.object({ hasNextPage: z.boolean() }) })
    .superRefine(({ pageInfo }, context) => {
      if (pageInfo.hasNextPage)
        reportIncomplete(context, 'GitHub holds more entries than it returned');
    })
    .transform(({ nodes }) => nodes);
}

/**
 * Decodes one page of a list that was selected with its `totalCount`, its nodes and
 * `pageInfo { hasNextPage endCursor }`.
 */
export function connectionPage<Node extends z.ZodTypeAny>(node: Node) {
  return z
    .object({
      totalCount: count,
      nodes: z.array(node),
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    })
    .superRefine(({ pageInfo }, context) => {
      if (pageInfo.hasNextPage && pageInfo.endCursor === null) {
        reportIncomplete(context, 'GitHub announced a further page without its cursor');
      }
    })
    .transform(({ totalCount, nodes, pageInfo }) => ({
      entries: nodes as z.output<Node>[],
      next: pageInfo.hasNextPage ? pageInfo.endCursor : null,
      totalCount,
    }));
}
