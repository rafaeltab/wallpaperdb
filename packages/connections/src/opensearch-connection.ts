import type { Client } from "@opensearch-project/opensearch";
import { BaseConnection } from "./base/base-connection.js";
import { createOpenSearchClient } from "./opensearch.js";
import type { OpenSearchConfig } from "./types.js";

export interface OpenSearchConnectionOptions {
  /**
   * Whether to reject unauthorized SSL certificates.
   * Default: true in production, false in test environments
   */
  rejectUnauthorized?: boolean;

  /**
   * Number of retries for initial connection
   * @default 2
   */
  retries?: number;

  /**
   * Delay between retries in milliseconds
   * @default 1000
   */
  retryDelay?: number;
}

/**
 * OpenSearch connection manager.
 * Extends BaseConnection to provide lifecycle management for OpenSearch Client.
 *
 * @example
 * ```typescript
 * const connection = new OpenSearchConnection(config);
 * await connection.initialize();
 *
 * const client = connection.getClient();
 * await client.index({...});
 *
 * await connection.close();
 * ```
 */
export class OpenSearchConnection extends BaseConnection<Client, OpenSearchConfig> {
  constructor(
    config: OpenSearchConfig,
    private readonly options: OpenSearchConnectionOptions = {}
  ) {
    super(config);
  }

  protected async createClient(): Promise<Client> {
    const client = createOpenSearchClient(this.config, {
      rejectUnauthorized: startupTlsVerification(this.options.rejectUnauthorized),
    });
    await pingForStartup(client, this.options.retries ?? 2, this.options.retryDelay ?? 1000);
    return client;
  }

  protected async closeClient(client: Client): Promise<void> {
    await client.close();
  }

  /**
   * Check OpenSearch connection health by pinging the cluster
   * and checking cluster health status.
   *
   * @returns true if cluster is accessible and healthy, false otherwise
   */
  async checkHealth(): Promise<boolean> {
    try {
      const client = this.getClient();

      // Ping to check basic connectivity
      await client.ping();

      // Check cluster health
      await client.cluster.health();

      return true;
    } catch (error) {
      console.error("OpenSearch health check failed:", error);
      return false;
    }
  }
}

function startupTlsVerification(configured: boolean | undefined): boolean | undefined {
  const isTest = process.env.NODE_ENV === "test";
  if (configured === undefined && !isTest) return undefined;
  return configured ?? !isTest;
}

async function pingForStartup(client: Client, retries: number, delay: number): Promise<void> {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      await client.ping();
      return;
    } catch (error) {
      if (attempt === retries - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
