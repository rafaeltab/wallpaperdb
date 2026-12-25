import { verifyWebhook } from '@clerk/backend/webhooks';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type ErasureReceipt, Erasures } from '../capabilities/erasure/index.js';
import type { Execution } from './execution.js';
import { problem } from './problem.js';

const signatureHeaders = ['svix-id', 'svix-timestamp', 'svix-signature'] as const;
const deletedUser = z.object({ id: z.string().min(1) });

function send(reply: FastifyReply, status: number, name: string, title: string) {
  return reply
    .code(status)
    .type('application/problem+json')
    .send(problem(status, name, title));
}
const failed = (reply: FastifyReply) =>
  send(reply, 503, 'erasure-unavailable', 'Erasure unavailable');

/** Null until every stream, quarantine and backup that can hold a copy has an age limit (#1372,
 * #1377). A date before that would be untrue. */
const copiesExpireAt: string | null = null;

/** Says only what each service confirmed. Nothing confirms the search index, and Asset doesn't
 * confirm when the files are gone. */
function representation(receipt: ErasureReceipt) {
  const { deletedWallpapers, withdrawnAssets, identityDeleted, completedAt } = receipt;
  return {
    status: completedAt ? 'completed' : 'in-progress',
    stages: {
      profile: { state: 'deleted' },
      wallpapers: {
        state: deletedWallpapers === null ? 'in-progress' : 'deleted',
        deletedCount: deletedWallpapers,
      },
      assets: {
        state: withdrawnAssets === null ? 'in-progress' : 'withdrawn',
        withdrawnCount: withdrawnAssets,
      },
      searchIndex: { state: 'requested' },
      clerk: { state: identityDeleted ? 'deleted' : 'in-progress' },
    },
    copiesExpireAt,
  };
}

/** The signature covers the exact bytes Clerk sent. */
async function verifiedEvent(request: FastifyRequest, signingSecret: string) {
  const headers = new Headers();
  for (const name of signatureHeaders) {
    const value = request.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  const body = Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '';
  try {
    return await verifyWebhook(
      new Request('https://user.invalid/webhooks/clerk', { method: 'POST', headers, body }),
      { signingSecret }
    );
  } catch {
    return null;
  }
}

export async function registerErasureRoutes(
  app: FastifyInstance,
  execution: Execution,
  config: { readonly clerkWebhookSigningSecret?: string }
) {
  app.post('/profile/me/erasure', (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const principal = request.profilePrincipal;
    if (!principal) return send(reply, 401, 'unauthorized', 'Unauthorized');
    return execution.run(
      Erasures.use((erasures) => erasures.request(principal)).pipe(
        Effect.match({
          onSuccess: (outcome) =>
            outcome._tag === 'Accepted'
              ? reply.code(202).send({ status: 'erasing', receiptToken: outcome.receiptToken })
              : send(reply, 401, 'unauthorized', 'Unauthorized'),
          onFailure: () => failed(reply),
        })
      ),
      request,
      reply
    );
  });
  app.get<{ Params: { token: string } }>(
    '/erasure-status/:token',
    { config: { skipAuth: true } },
    (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return execution.run(
        Erasures.use((erasures) => erasures.receipt(request.params.token)).pipe(
          Effect.match({
            onSuccess: (receipt) =>
              receipt
                ? reply.send(representation(receipt))
                : send(reply, 404, 'erasure-receipt-unavailable', 'Erasure receipt unavailable'),
            onFailure: () => failed(reply),
          })
        ),
        request,
        reply
      );
    }
  );
  await app.register(async (webhooks) => {
    webhooks.removeAllContentTypeParsers();
    webhooks.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_request, body, done) => done(null, body)
    );
    webhooks.post('/webhooks/clerk', { config: { skipAuth: true } }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!config.clerkWebhookSigningSecret)
        return execution.run(
          Effect.logError('Clerk webhook refused: CLERK_WEBHOOK_SIGNING_SECRET is not set', {
            cause: { category: 'configuration' },
          }).pipe(Effect.map(() => send(reply, 503, 'webhook-unavailable', 'Webhook unavailable'))),
          request,
          reply
        );
      const event = await verifiedEvent(request, config.clerkWebhookSigningSecret);
      if (!event) return send(reply, 400, 'invalid-webhook', 'Invalid webhook');
      if (event.type !== 'user.deleted') return reply.code(204).send();
      const user = deletedUser.safeParse(event.data);
      if (!user.success) return send(reply, 400, 'invalid-webhook', 'Invalid webhook');
      return execution.run(
        Erasures.use((erasures) => erasures.identityDeleted(user.data.id)).pipe(
          Effect.match({
            onSuccess: () => reply.code(204).send(),
            onFailure: () => failed(reply),
          })
        ),
        request,
        reply
      );
    });
  });
}
