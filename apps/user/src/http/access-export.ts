import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { type AccessExport, AccessExports } from '../capabilities/access-export/index.js';
import { profileErased } from '../capabilities/profile/index.js';
import type { Execution } from './execution.js';
import { problem } from './problem.js';
import { sendProfile } from './profile.js';

function representation(data: AccessExport) {
  return {
    exportedAt: data.exportedAt.toISOString(),
    profileId: data.profileId,
    profile: data.profile,
    handleAliases: data.aliases,
    profilePicture: data.pictureAssetId === null ? null : { assetId: data.pictureAssetId },
    wallpapers: data.wallpapers,
    wallpaperOwnership: {
      description:
        'IDs of the Wallpapers your Profile is recorded as owning. An ID that is also listed under "wallpapers" is the same Wallpaper.',
      wallpaperIds: data.ownedWallpaperIds,
    },
    assets: data.assets,
    profileEvents: data.events,
  };
}
export function registerAccessExportRoutes(app: FastifyInstance, execution: Execution) {
  app.get('/profile/me/export', (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const principal = request.profilePrincipal;
    if (!principal)
      return reply
        .code(401)
        .type('application/problem+json')
        .send(problem(401, 'unauthorized', 'Unauthorized'));
    return execution.run(
      AccessExports.use((exports) => exports.export(principal)).pipe(
        Effect.match({
          onSuccess: (data) =>
            reply
              .header('Content-Disposition', 'attachment; filename="wallpaperdb-export.json"')
              .send(representation(data)),
          onFailure: (failure) => {
            if (failure._tag === 'AccessExportErased') return sendProfile(reply, profileErased());
            return reply
              .code(503)
              .type('application/problem+json')
              .send(
                problem(
                  503,
                  'access-export-unavailable',
                  'Data export unavailable',
                  'Part of your data could not be read, so no export was created. Try again later.'
                )
              );
          },
        })
      ),
      request,
      reply
    );
  });
}
