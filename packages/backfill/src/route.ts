import type { IncomingHttpHeaders } from "node:http";
import { serviceAuthenticator } from "@wallpaperdb/auth/service";
import type { FastifyInstance, FastifyReply, FastifySchema } from "fastify";
import {
  type BackfillPage,
  backfillPageSchema,
  backfillPath,
  backfillRequestSchema,
} from "./contract.js";

/** Reads up to `limit` entities, ordered by ID, whose ID comes after `after`. The comparison
 * and the order use the same collation. `nextCursor` is the last ID that was read, also when that
 * entity was left out of the page. Only the last page has none. A failure rejects; the owner logs
 * its cause. */
export type BackfillRead = (request: {
  readonly after: string | undefined;
  readonly limit: number;
  readonly headers: IncomingHttpHeaders;
  readonly signal: AbortSignal;
}) => Promise<BackfillPage>;

export interface BackfillRoute {
  readonly collection: string;
  /** Gateway's backfill token. Without one, the route refuses every call. */
  readonly token: string | undefined;
  readonly read: BackfillRead;
}

/** Keeps the route out of the published OpenAPI document. */
const internal: FastifySchema & { readonly hide: true } = { hide: true };

function sendProblem(reply: FastifyReply, status: number, name: string, title: string) {
  const type = `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`;
  return reply.code(status).type("application/problem+json").send({ type, title, status });
}

function validPage(
  read: BackfillPage,
  { limit, cursor }: { readonly limit: number; readonly cursor?: string }
): BackfillPage | undefined {
  const page = backfillPageSchema.safeParse(read).data;
  if (page === undefined || page.entities.length > limit) return undefined;
  const distinct = new Set(page.entities.map(({ id }) => id));
  if (distinct.size < page.entities.length) return undefined;
  if (cursor !== undefined && (distinct.has(cursor) || page.nextCursor === cursor))
    return undefined;
  return page;
}

/** Serves one collection of an owning service to Gateway. */
export function registerBackfillRoute(app: FastifyInstance, route: BackfillRoute): void {
  const authenticate = serviceAuthenticator({ gateway: route.token });
  app.post(backfillPath(route.collection), { schema: internal }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!authenticate(request.headers.authorization))
      return sendProblem(reply, 401, "unauthorized", "Authentication required");
    const parsed = backfillRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendProblem(reply, 400, "invalid-request", "Invalid request");
    const { limit, cursor } = parsed.data;
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once("close", abort);
    try {
      const read = await route.read({
        after: cursor,
        limit,
        headers: request.headers,
        signal: controller.signal,
      });
      const page = validPage(read, { limit, cursor });
      if (page) return reply.send(page);
      request.log.error({ collection: route.collection }, "Backfill page breaks the contract");
    } catch {
      request.log.error({ collection: route.collection }, "Backfill page could not be read");
    } finally {
      reply.raw.off("close", abort);
    }
    return sendProblem(reply, 503, "service-unavailable", "Service unavailable");
  });
}
