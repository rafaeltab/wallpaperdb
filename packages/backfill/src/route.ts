import { serviceAuthenticator } from "@wallpaperdb/auth/service";
import type { FastifyInstance, FastifyReply, FastifySchema } from "fastify";
import {
  type BackfillEntity,
  type BackfillPage,
  backfillPageSchema,
  backfillPath,
  backfillRequestSchema,
} from "./contract.js";

/** Reads up to `limit` live entities, ordered by ID, whose ID comes after `after`. The comparison
 * and the order use the same collation. A failure rejects; the owner logs its cause. */
export type BackfillRead = (request: {
  readonly after: string | undefined;
  readonly limit: number;
  readonly signal: AbortSignal;
}) => Promise<readonly BackfillEntity[]>;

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

function toPage(
  entities: readonly BackfillEntity[],
  { limit, cursor }: { readonly limit: number; readonly cursor?: string }
): BackfillPage | undefined {
  const distinct = new Set(entities.map(({ id }) => id));
  if (entities.length > limit || distinct.size < entities.length) return undefined;
  if (cursor !== undefined && distinct.has(cursor)) return undefined;
  const last = entities.length === limit ? entities.at(-1) : undefined;
  return backfillPageSchema.safeParse({ entities, ...(last ? { nextCursor: last.id } : {}) }).data;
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
      const entities = await route.read({ after: cursor, limit, signal: controller.signal });
      const page = toPage(entities, { limit, cursor });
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
