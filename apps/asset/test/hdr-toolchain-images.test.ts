import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { functionalDetailTests } from './helpers/tags.js';

async function toolchainStage(dockerfile: string) {
  const text = await readFile(dockerfile, 'utf8');
  return /# hdr-toolchain:begin[^\n]*\n([\s\S]*?)# hdr-toolchain:end/.exec(text)?.[1];
}

it(
  'builds the development image from the same pinned HDR toolchain as the service image',
  functionalDetailTests,
  async () => {
    const service = await toolchainStage('Dockerfile');
    expect(service).toContain('AS hdr_toolchain_build');
    expect(await toolchainStage('Dockerfile.dev')).toBe(service);
  }
);
