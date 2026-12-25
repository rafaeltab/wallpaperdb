import { Readable } from 'node:stream';
import type { IncomingHttpHeaders } from 'node:http';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { AssetDelivery, type AssetOutcome } from '../capabilities/delivery/index.js';

function problem(reply: FastifyReply, status: number, name: string, title: string, detail: string) {
  return reply
    .code(status)
    .type('application/problem+json')
    .header('Cache-Control', 'no-store')
    .send({
      type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`,
      title,
      status,
      detail,
    });
}
function respond(reply: FastifyReply, outcome: AssetOutcome) {
  switch (outcome._tag) {
    case 'NotFound':
      return problem(
        reply,
        404,
        'profile-picture-not-found',
        'Profile picture not found',
        'This Profile picture is not publicly available.'
      );
    case 'Found': {
      if (reply.raw.destroyed) {
        outcome.body.close();
        return reply;
      }
      const stream = Readable.from(outcome.body);
      reply.raw.once('close', () => {
        stream.destroy();
        outcome.body.close();
      });
      reply.type(outcome.mimeType).header('Cache-Control', 'public, max-age=31536000, immutable');
      if (outcome.fileSizeBytes !== undefined)
        reply.header('Content-Length', outcome.fileSizeBytes);
      return reply.send(stream);
    }
  }
}
export function registerDeliveryRoutes(
  app: FastifyInstance,
  run: <A, E>(
    effect: Effect.Effect<A, E, AssetDelivery>,
    headers: IncomingHttpHeaders,
    signal?: AbortSignal
  ) => Promise<A>
) {
  app.get<{ Params: { pictureId: string } }>(
    '/profile-pictures/:pictureId',
    async (request, reply) => {
      const controller = new AbortController();
      reply.raw.once('close', () => controller.abort());
      const result = await run(
        AssetDelivery.use((service) => service.picture(request.params.pictureId)).pipe(
          Effect.catchTag('DeliveryUnavailable', () =>
            Effect.succeed({ _tag: 'Unavailable' } as const)
          )
        ),
        request.headers,
        controller.signal
      );
      if (result._tag === 'Unavailable')
        return problem(
          reply,
          503,
          'profile-picture-unavailable',
          'Profile picture unavailable',
          'Profile picture delivery is temporarily unavailable. Try again.'
        );
      return respond(reply, result);
    }
  );
}
