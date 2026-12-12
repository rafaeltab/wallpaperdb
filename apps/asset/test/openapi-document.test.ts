import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { openApiDocument } from '../src/openapi-document.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

it(
  'keeps the checked-in swagger.json equal to the generated OpenAPI document',
  drivingAdapterUnitTests,
  async () => {
    // Regenerate with `make run PACKAGE=asset SCRIPT=gen:swagger`, then `make format PACKAGE=asset`.
    expect(JSON.parse(await readFile('swagger.json', 'utf8'))).toEqual(
      JSON.parse(JSON.stringify(await openApiDocument()))
    );
  }
);
