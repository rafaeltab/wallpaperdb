import { OpenSearchContainer, type StartedOpenSearchContainer } from '@wallpaperdb/testcontainers';
import { type AddMethodsType, BaseTesterBuilder, type TesterInstance } from '../framework.js';
import type { CleanupTesterBuilder } from './CleanupTesterBuilder.js';
import type { DestroyTesterBuilder } from './DestroyTesterBuilder.js';
import type { DockerTesterBuilder } from './DockerTesterBuilder.js';
import type { SetupTesterBuilder } from './SetupTesterBuilder.js';
import { createTestLogger } from '@wallpaperdb/test-logger';

const logger = createTestLogger('OpenSearchTesterBuilder');

export interface OpenSearchOptions {
  image?: string;
  networkAlias?: string;
}

class OpenSearchBuilder {
  image = 'opensearchproject/opensearch:2';
  networkAlias = 'opensearch';

  withImage(image: string) {
    this.image = image;
    return this;
  }

  withNetworkAlias(alias: string) {
    this.networkAlias = alias;
    return this;
  }

  build(): OpenSearchOptions {
    return {
      image: this.image,
      networkAlias: this.networkAlias,
    };
  }
}

export interface OpenSearchConfig {
  container: StartedOpenSearchContainer;
  endpoint: {
    networked: string;
    fromHost: string;
    fromHostDockerInternal: string;
    directIp: string;
  };
  host: {
    networked: string;
    fromHost: string;
    fromHostDockerInternal: string;
    directIp: string;
  };
  port: {
    networked: string;
    fromHost: string;
    fromHostDockerInternal: string;
    directIp: string;
  };
  password: string;
  username: string;
  options: OpenSearchOptions;
}

/**
 * Helper class providing namespaced OpenSearch operations.
 */
class OpenSearchHelpers {
  tester: TesterInstance<OpenSearchTesterBuilder>;

  constructor(tester: TesterInstance<OpenSearchTesterBuilder>) {
    this.tester = tester;
  }

  /**
   * Get the OpenSearch configuration.
   * @throws Error if OpenSearch not initialized
   */
  get config(): OpenSearchConfig {
    const config = this.tester._openSearchConfig;
    if (!config) {
      throw new Error('OpenSearch not initialized. Call withOpenSearch() and setup() first.');
    }
    return config;
  }

  /**
   * Get the OpenSearch configuration.
   */
  tryGetConfig(): OpenSearchConfig | undefined {
    return this.tester._openSearchConfig;
  }
}

export class OpenSearchTesterBuilder extends BaseTesterBuilder<
  'opensearch',
  [DockerTesterBuilder, SetupTesterBuilder, DestroyTesterBuilder, CleanupTesterBuilder]
> {
  name = 'opensearch' as const;

  addMethods<
    TBase extends AddMethodsType<
      [DockerTesterBuilder, SetupTesterBuilder, DestroyTesterBuilder, CleanupTesterBuilder]
    >,
  >(Base: TBase) {
    return class OpenSearch extends Base {
      /** @internal */
      _openSearchConfig: OpenSearchConfig | undefined;
      // biome-ignore lint/plugin/noTypeAssertion: TypeScript mixin class `this` cannot statically prove the composed TesterInstance type
      readonly opensearch = new OpenSearchHelpers(this as TesterInstance<OpenSearchTesterBuilder>);

      withOpenSearch(configure: (opensearch: OpenSearchBuilder) => OpenSearchBuilder = (a) => a) {
        const options = configure(new OpenSearchBuilder()).build();
        const { image = 'opensearchproject/opensearch:2', networkAlias = 'opensearch' } = options;

        this.addSetupHook(async () => {
          logger.debug('Starting OpenSearch container...');

          // Auto-detect if network is available
          const dockerNetwork = this.docker.network;

          let container = new OpenSearchContainer(image).withSecurityEnabled(false);

          if (dockerNetwork) {
            container = container.withNetwork(dockerNetwork).withNetworkAliases(networkAlias);
          }

          const started = await container.start();

          const ip = started.getIpAddress('bridge');
          const host = {
            networked: networkAlias,
            fromHost: started.getHost(),
            fromHostDockerInternal: 'host.docker.internal',
            directIp: ip,
          };
          const port = {
            networked: '9200',
            fromHost: started.getPort('host').toString(),
            fromHostDockerInternal: started.getPort('host').toString(),
            directIp: '9200',
          };

          const endpoint = {
            networked: `http://${host.networked}:${port.networked}`,
            fromHost: started.getHttpUrl('host'),
            fromHostDockerInternal: `http://${host.fromHostDockerInternal}:${port.fromHostDockerInternal}`,
            directIp: started.getHttpUrl('directIp'),
          };

          this._openSearchConfig = {
            container: started,
            endpoint: endpoint,
            host: host,
            port: port,
            options: options,
            password: started.getPassword(),
            username: started.getUsername(),
          };

          logger.debug(
            { networked: endpoint.networked, fromHost: endpoint.fromHost },
            'OpenSearch started'
          );
        });

        this.addDestroyHook(async () => {
          if (this._openSearchConfig) {
            logger.debug('Stopping OpenSearch container...');
            await this._openSearchConfig.container.stop();
          }
        });

        return this;
      }
    };
  }
}
