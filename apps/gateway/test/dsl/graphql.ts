import { expect } from 'vitest';
import type {
  CatalogueUnavailable,
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import type { AssetUrls } from '../../src/graphql/index.js';
import type { HttpConfig } from '../../src/http/index.js';
import {
  closeGraphqlApps,
  graphqlDsl as graphqlProtocolFactory,
  type GraphqlProtocol,
  type GraphqlResponse,
} from './protocols/graphql-protocol.js';

class GraphqlGatewayDsl {
  constructor(readonly driver: GraphqlProtocol) {}

  get inbound() {
    if (!this.driver.inbound) throw new Error('Expected controlled catalogue inbound adapter');
    return this.driver.inbound;
  }

  get catalogueDriver() {
    if (!this.driver.catalogueDriver) throw new Error('Expected real catalogue driver');
    return this.driver.catalogueDriver;
  }

  get resolvers() {
    if (!this.driver.graphql) throw new Error('Expected direct GraphQL resolvers');
    return this.driver.graphql.resolvers;
  }

  givenWallpaper(outcome: Wallpaper | null | CatalogueUnavailable) {
    this.inbound.wallpaperOutcome = outcome;
    return this;
  }

  givenProfile(outcome: Profile | null | CatalogueUnavailable) {
    this.inbound.profileOutcome = outcome;
    return this;
  }

  givenSearchOutcome(outcome: SearchOutcome | CatalogueUnavailable) {
    this.inbound.searchOutcome = outcome;
    return this;
  }

  givenProfileSearchOutcome(outcome: ProfileSearchOutcome | CatalogueUnavailable) {
    this.inbound.profileSearchOutcome = outcome;
    return this;
  }

  givenBatchProfiles(outcome: Array<Profile | null> | CatalogueUnavailable) {
    this.inbound.batchOutcome = outcome;
    return this;
  }

  givenAllReadsUnavailable(cause?: unknown) {
    this.inbound.failAllReadsUnavailable(cause);
    return this;
  }

  givenUnexpectedDefect() {
    this.inbound.defect = true;
    return this;
  }

  query(
    document: string,
    options: { variables?: Record<string, unknown>; headers?: Record<string, string> } = {}
  ): Promise<GraphqlResponse> {
    return this.driver.execute(document, options);
  }

  introspectEnum(typeName: string) {
    return this.query(`{ __type(name:"${typeName}") { enumValues { name } } }`);
  }

  searchWallpapers(
    args = '',
    selection = 'edges{node{wallpaperId}}',
    headers?: Record<string, string>
  ) {
    const clause = args ? `(${args})` : '';
    return this.query(`{ searchWallpapers${clause} { ${selection} } }`, { headers });
  }

  getWallpaper(id: string, selection = 'wallpaperId', headers?: Record<string, string>) {
    return this.query(`{ getWallpaper(wallpaperId:"${id}") { ${selection} } }`, { headers });
  }

  getProfile(id: string, selection = 'id') {
    return this.query(`{ profile(id:"${id}") { ${selection} } }`);
  }

  getProfileByHandle(handle: string, selection = 'profile{id}') {
    return this.query(`{ profileByHandle(handle:"${handle}") { ${selection} } }`);
  }

  searchProfiles(args: string, selection = 'edges{node{id}}') {
    return this.query(`{ searchProfiles(${args}) { ${selection} } }`);
  }

  expectNoErrors(response: GraphqlResponse) {
    return this.driver.expectNoErrors(response);
  }

  expectErrorCode(response: GraphqlResponse, code: string) {
    return this.driver.expectErrorCode(response, code);
  }

  expectNoInboundCalls() {
    expect(this.inbound.calls).toEqual([]);
  }
}

export const graphqlGateway = {
  async controlled(asset: Partial<AssetUrls> = {}) {
    return new GraphqlGatewayDsl(await graphqlProtocolFactory.withControlledCatalogue(asset));
  },
  async withRealCatalogue(config?: HttpConfig) {
    return new GraphqlGatewayDsl(await graphqlProtocolFactory.withRealCatalogue(config));
  },
  closeAll: closeGraphqlApps,
};
