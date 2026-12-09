import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { functionalDetailTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { jobStateDirectory } from '../src/index.js';

it(
  'returns the root state directory for generation zero of the root issue',
  functionalDetailTests,
  () => {
    expect(jobStateDirectory('/var/factory', 100, 0, 100)).toBe('/var/factory');
  }
);

it(
  'resolves issue-scoped directories for non-root issues and later generations',
  functionalDetailTests,
  () => {
    expect(jobStateDirectory('/var/factory', 200, 0, 100)).toBe(
      resolve('/var/factory', 'issue-200')
    );
    expect(jobStateDirectory('/var/factory', 100, 2, 100)).toBe(
      resolve('/var/factory', 'issue-100-generation-2')
    );
    expect(jobStateDirectory('/var/factory', 200, 1)).toBe(
      resolve('/var/factory', 'issue-200-generation-1')
    );
  }
);
