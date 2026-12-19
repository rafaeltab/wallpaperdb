import {
  type DocumentNode,
  executeSync,
  GraphQLError,
  type GraphQLFormattedError,
  Kind,
  type OperationDefinitionNode,
  parse,
  validate,
} from 'graphql';
import type { GraphqlErrorDetail } from '@wallpaperdb/github-sdk';
import type { Admission, GitHubSimulation, OperationName } from './contract.js';
import { schema } from './graphql-schema.js';

export interface SupportedQuery {
  readonly document: DocumentNode;
  readonly operation: OperationName;
  readonly variables: Record<string, unknown> | undefined;
}

export interface GraphqlApi {
  /** Throws for a request the tester does not support. */
  read(text: string): SupportedQuery;
  /** `scripted` errors are reported beside the data, after any the query itself caused. */
  execute(
    query: SupportedQuery,
    admission: Admission,
    scripted: readonly GraphqlErrorDetail[]
  ): unknown;
}

interface GraphqlRequest {
  readonly query: string;
  readonly variables?: Record<string, unknown>;
}

/** Query names the SDK sends, mapped to the SDK operation they serve. */
const supportedQueries: ReadonlyMap<string, OperationName> = new Map([
  ['ReadRepository', 'readRepository'],
]);

function isGraphqlRequest(body: object): body is GraphqlRequest {
  return 'query' in body && typeof body.query === 'string';
}

function readRequest(text: string): GraphqlRequest | null {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body !== 'object' || body === null) return null;
    return isGraphqlRequest(body) ? body : null;
  } catch {
    return null;
  }
}

function parseDocument(query: string): DocumentNode | null {
  try {
    return parse(query);
  } catch {
    return null;
  }
}

function operationsOf(document: DocumentNode): OperationDefinitionNode[] {
  return document.definitions.filter((definition) => definition.kind === Kind.OPERATION_DEFINITION);
}

function supportedOperation(operations: readonly OperationDefinitionNode[]) {
  const [operation, ...others] = operations;
  if (!operation || others.length > 0 || operation.operation !== 'query') return undefined;
  return supportedQueries.get(operation.name?.value ?? '');
}

const describeOperation = (operation: OperationDefinitionNode) =>
  `${operation.operation} ${operation.name?.value ?? '<anonymous>'}`;

/** GitHub reports the error class beside the message instead of under `extensions`. */
function formatError(error: GraphQLError): GraphQLFormattedError & { type?: unknown } {
  const { extensions, ...formatted } = error.toJSON();
  return extensions?.type === undefined ? formatted : { type: extensions.type, ...formatted };
}

function scriptedError({ type, message, path }: GraphqlErrorDetail) {
  return { ...(type === null ? {} : { type }), ...(path === null ? {} : { path }), message };
}

export function createGraphqlApi(simulation: GitHubSimulation): GraphqlApi {
  const { owner, repository } = simulation.target;
  const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

  function resolvers(admission: Admission) {
    return {
      repository(target: { owner: string; name: string }) {
        if (same(target.owner, owner) && same(target.name, repository)) {
          return simulation.repository();
        }
        throw new GraphQLError(
          `Could not resolve to a Repository with the name '${target.owner}/${target.name}'.`,
          { extensions: { type: 'NOT_FOUND' } }
        );
      },
      rateLimit: () => ({ cost: admission.graphqlCost }),
    };
  }

  function read(text: string): SupportedQuery {
    const request = readRequest(text);
    const document = request && parseDocument(request.query);
    if (!document) throw simulation.unsupported('a GraphQL request without a valid document');
    const operations = operationsOf(document);
    const operation = supportedOperation(operations);
    if (!operation) {
      const described = operations.map(describeOperation).join(', ');
      throw simulation.unsupported(`the GraphQL request (${described})`);
    }
    const [invalid] = validate(schema, document);
    if (invalid) throw simulation.unsupported(`the GraphQL selection (${invalid.message})`);
    return { document, operation, variables: request.variables };
  }

  return {
    read,
    execute({ document, variables }, admission, scripted) {
      const { data, errors = [] } = executeSync({
        schema,
        document,
        rootValue: resolvers(admission),
        variableValues: variables,
      });
      const reported = [...errors.map(formatError), ...scripted.map(scriptedError)];
      return reported.length > 0 ? { data, errors: reported } : { data };
    },
  };
}
