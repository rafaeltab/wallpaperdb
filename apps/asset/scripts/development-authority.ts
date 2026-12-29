import { initialSourcePolicies } from '../src/capabilities/sources/index.js';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parse } from 'dotenv';
import { parseAuthority } from '../src/authority.js';
import { renderBrokerConfiguration } from '../src/adapters/commands/index.js';

export function developmentIssuer(environment: Readonly<Record<string, string | undefined>>) {
  let domain = environment.CLERK_DOMAIN?.trim();
  if (
    !domain &&
    environment.CLERK_PUBLISHABLE_KEY &&
    environment.CLERK_PUBLISHABLE_KEY !== 'replace_with_valid_clerk_publishable_key'
  ) {
    const key = /^pk_(?:test|live)_([A-Za-z0-9+/=_-]+)$/.exec(environment.CLERK_PUBLISHABLE_KEY);
    if (!key?.[1]) throw new Error('Invalid configured Clerk publishable key');
    const decoded = Buffer.from(key[1], 'base64').toString('utf8');
    if (!decoded.endsWith('$')) throw new Error('Invalid configured Clerk publishable key');
    domain = decoded.slice(0, -1);
  }
  const issuer = new URL(
    domain?.startsWith('https://')
      ? domain
      : `https://${domain || 'unconfigured.clerk.accounts.dev'}`
  );
  if (
    issuer.protocol !== 'https:' ||
    issuer.username ||
    issuer.password ||
    issuer.port ||
    issuer.pathname !== '/' ||
    issuer.search ||
    issuer.hash
  )
    throw new Error('Clerk issuer must be an HTTPS origin');
  return issuer.origin;
}
/** What pictures accepted by default before. Any other list is the developer's own choice. */
const formerPictureModels = [
  ['sdr-webp', 'animated-sdr-webp'],
  ['sdr-webp', 'animated-sdr-webp', 'hdr-pq-avif', 'hdr-hlg-avif'],
  ['sdr-webp', 'animated-sdr-webp', 'hdr-pq-avif', 'hdr-hlg-avif', 'animated-hdr-pq-avif'],
];
const secret = () => randomBytes(32).toString('hex');
const credential = (user: string) => ({ user, password: secret(), revision: '1' });
const contributorErasure = () => ({
  operator: credential('contributor-erasure-operator'),
  user: credential('contributor-erasure-user'),
  wallpaper: credential('contributor-erasure-wallpaper'),
});
const erasureLedger = () => ({
  operator: credential('erasure-ledger-operator'),
  user: credential('erasure-ledger-user'),
});
const login = ({ user, password }: { user: string; password: string }) => ({ user, password });
export async function configureDevelopment(
  root: string,
  options: {
    readonly issuer: string;
    readonly ingress: string;
    readonly additionalAuthorizedOrigins?: readonly string[];
  }
) {
  const path = join(root, 'apps/asset/.authority.json');
  const budget = { maxBytes: 16 * 1024 * 1024, maxMessages: 10000 };
  let existing: string | undefined;
  try {
    existing = await readFile(path, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const raw = existing
    ? JSON.parse(existing)
    : {
        revision: 'development-1',
        operatorNotification: {
          url: 'http://asset-operator-inbox:3012/events',
          token: secret(),
          revision: '1',
        },
        broker: {
          service: credential('asset-service'),
          operator: credential('asset-operator'),
          maxAckPending: 32,
          streams: {
            ASSET_COMMANDS: budget,
            ASSET_RESULTS: budget,
            ASSET_QUARANTINE: budget,
            ASSET_OPERATIONS: budget,
          },
        },
        contributorErasure: contributorErasure(),
        erasureLedger: erasureLedger(),
        applications: {
          wallpaper: {
            ownerNamespace: 'clerk-development',
            allowedOperations: ['create', 'delete'],
            allowedTypes: ['wallpaper'],
            credentials: [credential('wallpaper-1')],
          },
          user: {
            ownerNamespace: 'clerk-development',
            allowedOperations: ['create', 'delete', 'erase-owner'],
            allowedTypes: ['picture'],
            credentials: [credential('user-1')],
          },
        },
        identityProviders: {
          clerk: {
            adapter: 'clerk',
            ownerNamespace: 'clerk-development',
            issuer: options.issuer,
            jwksUrl: `${options.issuer}/.well-known/jwks.json`,
            tokenProfile: 'session',
            authorizedParties: [options.ingress, options.ingress.replace('localhost', '127.0.0.1')],
            audience: [],
            requireAuthorizedParty: false,
          },
        },
        assetTypes: structuredClone(initialSourcePolicies),
        delivery: { maxAttempts: 3, retryDelayMs: 1000, pollMs: 1000, shutdownTimeoutMs: 5000 },
      };
  // Explicit setup upgrades the former empty type entries, adds the initial materialization
  // arrays to entries without any, adds HDR to the former picture models, and adds missing
  // erasure credentials, while preserving others.
  let upgraded = false;
  if (raw.broker && !raw.contributorErasure) {
    raw.contributorErasure = contributorErasure();
    upgraded = true;
  }
  if (raw.broker && !raw.erasureLedger) {
    raw.erasureLedger = erasureLedger();
    upgraded = true;
  }
  for (const [type, policy] of Object.entries(initialSourcePolicies)) {
    const entry = raw.assetTypes?.[type];
    if (entry && Object.keys(entry).length === 0) {
      raw.assetTypes[type] = structuredClone(policy);
      upgraded = true;
    } else if (entry && !('materialization' in entry)) {
      entry.materialization = structuredClone(policy.materialization);
      upgraded = true;
    }
  }
  const pictures = raw.assetTypes?.picture?.admission;
  if (formerPictureModels.some((models) => isDeepStrictEqual(pictures?.sourceModels, models))) {
    pictures.sourceModels = [...initialSourcePolicies.picture.admission.sourceModels];
    upgraded = true;
  }
  // User erases Owners. Setup grants that only to the operations it generated before, so an
  // operator's own restriction stays.
  const user = raw.applications?.user;
  if (isDeepStrictEqual(user?.allowedOperations, ['create', 'delete'])) {
    user.allowedOperations.push('erase-owner');
    upgraded = true;
  }
  let authority = parseAuthority(raw);
  const additionalOrigins = (options.additionalAuthorizedOrigins ?? []).map((value) => {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error('Authorized origin must be an HTTP(S) origin');
    return url.origin;
  });
  const zerotwo = new URL(options.ingress);
  zerotwo.hostname = 'zerotwo';
  const provider = authority.identityProviders.clerk;
  if (!provider && additionalOrigins.length > 0) {
    throw new Error('Development Clerk identity provider is required');
  }
  let originsChanged = false;
  if (provider) {
    const origins = [
      ...new Set([...provider.authorizedParties, zerotwo.origin, ...additionalOrigins]),
    ];
    originsChanged =
      origins.length !== provider.authorizedParties.length ||
      origins.some((origin, index) => origin !== provider.authorizedParties[index]);
    raw.identityProviders.clerk.authorizedParties = origins;
    authority = parseAuthority(raw);
  }
  const resolvesPlaceholder =
    authority.identityProviders.clerk?.issuer === 'https://unconfigured.clerk.accounts.dev' &&
    options.issuer !== 'https://unconfigured.clerk.accounts.dev';
  if (resolvesPlaceholder) {
    raw.identityProviders.clerk.issuer = options.issuer;
    raw.identityProviders.clerk.jwksUrl = `${options.issuer}/.well-known/jwks.json`;
    authority = parseAuthority(raw);
  }
  await mkdir(join(root, 'apps/asset'), { recursive: true });
  await mkdir(join(root, 'infra/nats'), { recursive: true });
  if (!existing)
    await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  else if (resolvesPlaceholder || upgraded || originsChanged)
    await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  const brokerPath = join(root, 'infra/nats/.generated.conf');
  await writeFile(brokerPath, renderBrokerConfiguration(authority), { mode: 0o600 });
  await chmod(brokerPath, 0o600);
  const inboxPath = join(root, 'infra/.operator-inbox.json');
  await writeFile(
    inboxPath,
    `${JSON.stringify({ operatorNotification: { token: authority.operatorNotification.token } })}\n`,
    { mode: 0o600 }
  );
  await chmod(inboxPath, 0o600);
  const application = authority.applications.wallpaper;
  const selected = application?.credentials[0];
  if (!application || !selected) throw new Error('Wallpaper application credential is required');
  const workflowPath = join(root, 'apps/wallpaper/.workflow.json');
  await mkdir(join(root, 'apps/wallpaper'), { recursive: true });
  await writeFile(
    workflowPath,
    `${JSON.stringify(
      {
        operatorNotification: {
          url: authority.operatorNotification.url,
          token: authority.operatorNotification.token,
        },
        ownerNamespace: application.ownerNamespace,
        credential: login(selected),
        contributorErasure: { credential: login(authority.contributorErasure.wallpaper) },
        identityProviders: Object.values(authority.identityProviders)
          .filter((provider) => provider.ownerNamespace === application.ownerNamespace)
          .map(({ adapter: _adapter, tokenProfile: _profile, ...provider }) => provider),
        ...authority.delivery,
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  );
  await chmod(workflowPath, 0o600);
  const userCredential = authority.applications.user?.credentials[0];
  if (!userCredential) throw new Error('User application credential is required');
  const ledger = authority.erasureLedger;
  const userWorkflow = join(root, 'apps/user/.workflow.json');
  await mkdir(join(root, 'apps/user'), { recursive: true });
  await writeFile(
    userWorkflow,
    `${JSON.stringify(
      {
        credential: login(userCredential),
        contributorErasure: { credential: login(authority.contributorErasure.user) },
        erasureLedger: { credential: login(ledger.user), natsUrl: ledger.natsUrl },
        operatorNotification: {
          url: authority.operatorNotification.url,
          token: authority.operatorNotification.token,
        },
        ...authority.delivery,
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  );
  await chmod(userWorkflow, 0o600);
  return authority.identity;
}
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { 'authorized-origin': { type: 'string', multiple: true } },
  });
  const root = resolve('../..');
  const environment = parse(await readFile(join(root, 'apps/user/.env'), 'utf8'));
  const worktree = await readFile(join(root, '.worktree'), 'utf8');
  const port = /^INGRESS_PORT\s*[:?]?=\s*(\d+)/m.exec(worktree)?.[1];
  if (!port) throw new Error('Run worktree setup before generating Asset authority');
  const identity = await configureDevelopment(root, {
    issuer: developmentIssuer(environment),
    additionalAuthorizedOrigins: values['authorized-origin'],
    ingress: `http://localhost:${port}`,
  });
  process.stdout.write(`Asset development authority ready: ${identity}\n`);
}
