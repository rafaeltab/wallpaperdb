import { Effect, Layer } from 'effect';
import { AuthorAuthentication } from '../../src/adapters/authors/index.js';
import { Availability } from '../../src/capabilities/availability/index.js';
import type { FirstSources } from '../../src/capabilities/first-sources/index.js';
import { Sources } from '../../src/capabilities/sources/index.js';
import { createHttpApp } from '../../src/http/index.js';

export const firstSourceToken = 'first-source-service-token';
const unused = () => Effect.die('unused');
/** Asset's HTTP application with only its first Sources configured. */
export const firstSourceHttp = <E>(
  firstSourceServices: Layer.Layer<FirstSources, E>,
  firstSourceServiceToken: string = firstSourceToken
) =>
  createHttpApp(
    { nodeEnv: 'test', port: 3003 },
    Layer.succeed(Availability, { health: unused, ready: unused }),
    {
      firstSourceServices,
      firstSourceServiceToken,
      sourceServices: Layer.merge(
        Layer.succeed(AuthorAuthentication, { verify: () => Effect.succeed(null) }),
        Layer.succeed(Sources, {
          selectDefault: unused,
          withdraw: unused,
          policy: unused,
          list: unused,
          create: unused,
          status: unused,
          upload: unused,
          uploadTemporary: unused,
          crop: unused,
          cancel: unused,
          accept: unused,
          original: unused,
          deliver: unused,
        })
      ),
    }
  );
