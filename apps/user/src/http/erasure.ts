import { verifyWebhook } from '@clerk/backend/webhooks';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Erasures } from '../capabilities/erasure/index.js';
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
              ? reply.code(202).send({ status: 'erasing' })
              : send(reply, 401, 'unauthorized', 'Unauthorized'),
          onFailure: () => failed(reply),
        })
      ),
      request,
      reply
    );
  });
  await app.register(async (webhooks) => {
    webhooks.removeAllContentTypeParsers();
    webhooks.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_request, body, done) => done(null, body)
    );
    webhooks.post('/webhooks/clerk', { config: { skipAuth: true } }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      // Clerk retries a 5xx, so events survive until the secret is configured.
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
