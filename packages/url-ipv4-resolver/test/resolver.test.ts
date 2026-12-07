import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { resolveUrlIpv4 } from '../src/index.js';
import { drivenAdapterIntegrationTests, functionalDetailTests } from './helpers/tags.js';

const ipv4Regex = /^(25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)){3}$/;
describe('Resolver', functionalDetailTests, () => {
  it('Leaves IP addresses as is', async () => {
    const given = '127.0.0.1';

    const result = await resolveUrlIpv4(given);

    expect(result).toBe('127.0.0.1');
  });

  it('resolves a bare hostname whose final label contains Devanagari digits', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue({ family: 4, address: '192.0.2.37' });
    syncBuiltinESMExports();
    try {
      await expect(resolveUrlIpv4('host.१२')).resolves.toBe('192.0.2.37');
      expect(lookup).toHaveBeenCalledWith('host.१२', { family: 4 });
    } finally {
      lookup.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each([
    '',
    'foo..example',
    'foo.example.',
    '-foo.example',
    'foo-.example',
    'foo.123',
    `${'a'.repeat(64)}.example`,
    // Thirty-two supplementary letters occupy 64 UTF-16 code units.
    `${'\u{10400}'.repeat(32)}.example`,
    Array.from({ length: 5 }, () => 'a'.repeat(52)).join('.'),
  ])('rejects invalid bare hostname %j as an invalid URL', async (input) => {
    await expect(resolveUrlIpv4(input)).rejects.toMatchObject({ code: 'ERR_INVALID_URL' });
  });
});

describe('Resolver DNS lookups', drivenAdapterIntegrationTests, () => {
  it('Should resolve plain localhost to 127.0.0.1', async () => {
    const given = 'localhost';

    const result = await resolveUrlIpv4(given);

    expect(result).toBe('127.0.0.1');
  });

  it('Should resolve example.com to an ip', async () => {
    const given = 'example.com';

    const result = await resolveUrlIpv4(given);

    expect(result).toMatch(ipv4Regex);
  });

  it('Should resolve plain localhost to 127.0.0.1 inside a sql connectionstring', async () => {
    const given = 'postgres://username:password@localhost:5432/database_name?sslmode=disable';

    const result = await resolveUrlIpv4(given);

    expect(result).toBe(
      'postgres://username:password@127.0.0.1:5432/database_name?sslmode=disable'
    );
  });
});
