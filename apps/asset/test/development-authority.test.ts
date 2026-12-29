import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configureDevelopment, developmentIssuer } from '../scripts/development-authority.js';
import { readAuthority } from '../src/authority.js';
import { drivingAdapterIntegrationTests, functionalDetailTests } from './helpers/tags.js';

// classification/uncertain: driving-adapter/integration — treats the development setup script as a CLI entry point over temp files; is detail/unit or service-composition/integration the better fit?
it(
  'preserves configured identities and credentials across setup and keeps generated secrets private',
  drivingAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-dev-authority-'));
    try {
      await configureDevelopment(directory, {
        issuer: 'https://unconfigured.clerk.accounts.dev',
        ingress: 'http://localhost:8970',
      });
      const initial = readAuthority(join(directory, 'apps/asset/.authority.json'));
      expect(initial.identityProviders.clerk?.authorizedParties).toEqual([
        'http://localhost:8970',
        'http://127.0.0.1:8970',
        'http://zerotwo:8970',
      ]);
      await configureDevelopment(directory, {
        issuer: 'https://selected.clerk.accounts.dev',
        ingress: 'http://localhost:8970',
      });
      const path = join(directory, 'apps/asset/.authority.json');
      const first = await readFile(path, 'utf8');
      const authority = readAuthority(path);
      expect(authority.identityProviders.clerk?.issuer).toBe('https://selected.clerk.accounts.dev');
      expect(authority.broker.service.password).toBe(initial.broker.service.password);
      expect(authority.applications.user?.allowedOperations).toEqual([
        'create',
        'delete',
        'erase-owner',
      ]);
      expect(authority.applications.wallpaper?.allowedOperations).toEqual(['create', 'delete']);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      const userWorkflow = join(directory, 'apps/user/.workflow.json');
      const userConfig = JSON.parse(await readFile(userWorkflow, 'utf8'));
      expect(userConfig.credential).toEqual({
        user: authority.applications.user?.credentials[0]?.user,
        password: authority.applications.user?.credentials[0]?.password,
      });
      expect(userConfig.operatorNotification).toEqual({
        url: authority.operatorNotification.url,
        token: authority.operatorNotification.token,
      });
      expect((await stat(userWorkflow)).mode & 0o777).toBe(0o600);
      const wallpaperConfig = JSON.parse(
        await readFile(join(directory, 'apps/wallpaper/.workflow.json'), 'utf8')
      );
      for (const [config, credential] of [
        [userConfig, authority.contributorErasure.user],
        [wallpaperConfig, authority.contributorErasure.wallpaper],
      ] as const)
        expect(config.contributorErasure).toEqual({
          credential: { user: credential.user, password: credential.password },
        });
      const ledger = authority.erasureLedger.user;
      expect(userConfig.erasureLedger).toEqual({
        credential: { user: ledger.user, password: ledger.password },
      });
      expect(wallpaperConfig.erasureLedger).toBeUndefined();
      await configureDevelopment(directory, {
        issuer: 'https://selected.clerk.accounts.dev',
        ingress: 'http://localhost:8970',
      });
      expect(await readFile(path, 'utf8')).toBe(first);
      const previous = JSON.parse(first);
      previous.applications.user.allowedOperations = ['create', 'delete'];
      await writeFile(path, JSON.stringify(previous));
      await configureDevelopment(directory, {
        issuer: 'https://selected.clerk.accounts.dev',
        ingress: 'http://localhost:8970',
      });
      expect(await readFile(path, 'utf8')).toBe(first);
      const restricted = JSON.parse(first);
      restricted.applications.user.allowedOperations = ['create'];
      await writeFile(path, JSON.stringify(restricted));
      await configureDevelopment(directory, {
        issuer: 'https://selected.clerk.accounts.dev',
        ingress: 'http://localhost:8970',
      });
      expect(readAuthority(path).applications.user?.allowedOperations).toEqual(['create']);
      await writeFile(path, '{}');
      await expect(
        configureDevelopment(directory, {
          issuer: 'https://selected.clerk.accounts.dev',
          ingress: 'http://localhost:8970',
        })
      ).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'selects the configured development Clerk issuer from the explicit domain or publishable key',
  functionalDetailTests,
  () => {
    const key = `pk_test_${Buffer.from('selected.clerk.accounts.dev$').toString('base64')}`;
    expect(developmentIssuer({ CLERK_PUBLISHABLE_KEY: key })).toBe(
      'https://selected.clerk.accounts.dev'
    );
    expect(
      developmentIssuer({ CLERK_DOMAIN: 'explicit.clerk.accounts.dev', CLERK_PUBLISHABLE_KEY: key })
    ).toBe('https://explicit.clerk.accounts.dev');
    expect(developmentIssuer({})).toBe('https://unconfigured.clerk.accounts.dev');
    expect(
      developmentIssuer({ CLERK_PUBLISHABLE_KEY: 'replace_with_valid_clerk_publishable_key' })
    ).toBe('https://unconfigured.clerk.accounts.dev');
    expect(() => developmentIssuer({ CLERK_PUBLISHABLE_KEY: 'invalid' })).toThrow();
  }
);

// classification/uncertain: driving-adapter/integration — treats the development setup script as a CLI entry point over temp files; is detail/unit or service-composition/integration the better fit?
it.each([false, true])(
  'adds explicitly configured origins to both services with duplicate existing origins: %s',
  drivingAdapterIntegrationTests,
  async (duplicateExistingOrigins) => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-dev-origins-'));
    const options = {
      issuer: 'https://selected.clerk.accounts.dev',
      ingress: 'http://localhost:8970',
    };
    try {
      await configureDevelopment(directory, options);
      const path = join(directory, 'apps/asset/.authority.json');
      const initial = readAuthority(path);
      const existing = JSON.parse(await readFile(path, 'utf8'));
      const legacyOrigins = ['http://localhost:8970', 'http://127.0.0.1:8970'];
      existing.identityProviders.clerk.authorizedParties = duplicateExistingOrigins
        ? [...legacyOrigins, ...legacyOrigins]
        : legacyOrigins;
      await writeFile(path, JSON.stringify(existing));
      await configureDevelopment(directory, {
        ...options,
        additionalAuthorizedOrigins: ['http://wallpaperdb-http.test:8970/'],
      });
      await configureDevelopment(directory, {
        ...options,
        additionalAuthorizedOrigins: ['http://zerotwo:8970'],
      });
      await configureDevelopment(directory, options);
      const configured = readAuthority(path);
      const expected = [
        'http://localhost:8970',
        'http://127.0.0.1:8970',
        'http://zerotwo:8970',
        'http://wallpaperdb-http.test:8970',
      ];
      expect(configured.identityProviders.clerk?.authorizedParties).toEqual(expected);
      expect(configured.broker).toEqual(initial.broker);
      expect(configured.applications).toEqual(initial.applications);
      expect(configured.identityProviders.clerk?.requireAuthorizedParty).toBe(
        initial.identityProviders.clerk?.requireAuthorizedParty
      );
      const workflow = JSON.parse(
        await readFile(join(directory, 'apps/wallpaper/.workflow.json'), 'utf8')
      );
      expect(workflow.identityProviders[0].authorizedParties).toEqual(expected);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

// classification/uncertain: driving-adapter/integration — treats the development setup script as a CLI entry point over temp files; is detail/unit or service-composition/integration the better fit?
it.each([
  '*',
  'file:///tmp/origin',
  'http://example.test/path',
  'http://user:password@example.test',
  'https://example.test?query=yes',
])(
  'rejects an additional origin that is not an HTTP(S) origin: %s',
  drivingAdapterIntegrationTests,
  async (origin) => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-invalid-origin-'));
    try {
      await configureDevelopment(directory, {
        issuer: 'https://selected.clerk.accounts.dev',
        ingress: 'http://localhost:8970',
      });
      const path = join(directory, 'apps/asset/.authority.json');
      const before = await readFile(path, 'utf8');
      await expect(
        configureDevelopment(directory, {
          issuer: 'https://selected.clerk.accounts.dev',
          ingress: 'http://localhost:8970',
          additionalAuthorizedOrigins: [origin],
        })
      ).rejects.toThrow();
      expect(await readFile(path, 'utf8')).toBe(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

// classification/uncertain: driving-adapter/integration — treats the development setup script as a CLI entry point over temp files; is detail/unit or service-composition/integration the better fit?
it(
  'gives an authority from before erasure both the erase-owner grant and the erasure credentials',
  drivingAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-dev-erasure-'));
    const options = {
      issuer: 'https://selected.clerk.accounts.dev',
      ingress: 'http://localhost:8970',
    };
    try {
      await configureDevelopment(directory, options);
      const path = join(directory, 'apps/asset/.authority.json');
      const initial = readAuthority(path);
      const {
        contributorErasure: _removed,
        erasureLedger: _ledger,
        ...existing
      } = JSON.parse(await readFile(path, 'utf8'));
      existing.applications.user.allowedOperations = ['create', 'delete'];
      await writeFile(path, JSON.stringify(existing));
      await configureDevelopment(directory, options);
      const upgraded = readAuthority(path);
      expect(upgraded.contributorErasure.user.password).not.toBe(
        initial.contributorErasure.user.password
      );
      expect(upgraded.erasureLedger.user.password).not.toBe(initial.erasureLedger.user.password);
      expect(upgraded.identity).toBe(initial.identity);
      expect(upgraded.applications).toEqual(initial.applications);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

// classification/uncertain: driving-adapter/integration — treats the development setup script as a CLI entry point over temp files; is detail/unit or service-composition/integration the better fit?
it(
  'adds the initial materialization arrays to an existing development authority without them',
  drivingAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-dev-materialization-'));
    const options = {
      issuer: 'https://selected.clerk.accounts.dev',
      ingress: 'http://localhost:8970',
    };
    try {
      await configureDevelopment(directory, options);
      const path = join(directory, 'apps/asset/.authority.json');
      const initial = readAuthority(path);
      const existing = JSON.parse(await readFile(path, 'utf8'));
      delete existing.assetTypes.wallpaper.materialization;
      existing.assetTypes.picture.materialization = { renditions: [] };
      await writeFile(path, JSON.stringify(existing));
      await configureDevelopment(directory, options);
      const configured = readAuthority(path);
      expect(configured.assetTypes.wallpaper).toEqual(initial.assetTypes.wallpaper);
      expect(configured.assetTypes.picture?.materialization).toEqual({ renditions: [] });
      expect(configured.broker).toEqual(initial.broker);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

const currentPictureModels = [
  'sdr-webp',
  'animated-sdr-webp',
  'hdr-pq-avif',
  'hdr-hlg-avif',
  'animated-hdr-pq-avif',
  'gain-map-iso-jpeg',
  'gain-map-ultra-hdr-jpeg',
  'gain-map-apple-jpeg',
  'gain-map-apple-maker-note-jpeg',
];

it.each([
  {
    name: 'adds HDR to pictures that accept the former SDR list',
    before: ['sdr-webp', 'animated-sdr-webp'],
    after: currentPictureModels,
  },
  {
    name: 'adds animated HDR to pictures that accept the former HDR list',
    before: ['sdr-webp', 'animated-sdr-webp', 'hdr-pq-avif', 'hdr-hlg-avif'],
    after: currentPictureModels,
  },
  {
    name: 'adds gain-map JPEG to pictures that accept the former AVIF list',
    before: [
      'sdr-webp',
      'animated-sdr-webp',
      'hdr-pq-avif',
      'hdr-hlg-avif',
      'animated-hdr-pq-avif',
    ],
    after: currentPictureModels,
  },
  {
    name: 'leaves a list the developer chose alone',
    before: ['sdr-webp'],
    after: ['sdr-webp'],
  },
])(
  'upgrades existing picture models: $name',
  drivingAdapterIntegrationTests,
  async ({ before, after }) => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-dev-hdr-'));
    const options = {
      issuer: 'https://selected.clerk.accounts.dev',
      ingress: 'http://localhost:8970',
    };
    try {
      await configureDevelopment(directory, options);
      const path = join(directory, 'apps/asset/.authority.json');
      const initial = readAuthority(path);
      const existing = JSON.parse(await readFile(path, 'utf8'));
      existing.assetTypes.picture.admission.sourceModels = before;
      await writeFile(path, JSON.stringify(existing));
      await configureDevelopment(directory, options);
      const configured = readAuthority(path);
      expect(configured.assetTypes.picture?.admission.sourceModels).toEqual(after);
      expect(configured.assetTypes.wallpaper).toEqual(initial.assetTypes.wallpaper);
      expect(configured.broker).toEqual(initial.broker);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
