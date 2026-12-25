import { Effect } from 'effect';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { Profiles } from '../capabilities/profile/index.js';
import type { Execution } from './execution.js';
import { problem } from './problem.js';
import { sendProfile } from './profile.js';

const remove = z.object({ expectedVersion: z.number().int().positive().safe() });

function malformed(reply: FastifyReply) {
  return reply
    .code(400)
    .type('application/problem+json')
    .send(
      problem(
        400,
        'invalid-picture-command',
        'Invalid picture command',
        'A positive integer expected Profile version is required'
      )
    );
}

export function registerPictureRoutes(app: FastifyInstance, execution: Execution) {
  app.delete('/profile/me/picture', (request, reply) => {
    const principal = request.profilePrincipal;
    const parsed = remove.safeParse(request.body);
    if (!principal || !parsed.success) return malformed(reply);
    return execution.run(
      Profiles.use((profiles) =>
        profiles.removePicture(principal, parsed.data.expectedVersion)
      ).pipe(
        Effect.match({
          onSuccess: (outcome) => sendProfile(reply, outcome),
          onFailure: () =>
            reply
              .code(500)
              .type('application/problem+json')
              .send(problem(500, 'generic-server', 'Internal server error')),
        })
      ),
      request,
      reply
    );
  });
}
