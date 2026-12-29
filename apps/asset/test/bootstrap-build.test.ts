import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { capabilityCode, imageWorkers, renditionCode } from '../scripts/capability-code.js';
import { serviceCompositionTests } from './helpers/tags.js';

async function importsFrom(
  file: string,
  visited = new Set<string>()
): Promise<{
  external: Set<string>;
  deferred: Set<string>;
}> {
  const external = new Set<string>();
  const deferred = new Set<string>();
  if (visited.has(file)) return { external, deferred };
  visited.add(file);
  const source = ts.createSourceFile(
    file,
    await readFile(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  );
  const dependencies: string[] = [];
  function inspect(node: ts.Node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const dependency = node.moduleSpecifier.text;
      if (dependency.startsWith('.')) dependencies.push(resolve(dirname(file), dependency));
      else external.add(dependency);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const target = node.arguments[0];
      if (target && ts.isStringLiteral(target)) {
        if (target.text.startsWith('.')) deferred.add(resolve(dirname(file), target.text));
        else external.add(target.text);
      }
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
  for (const dependency of dependencies) {
    const nested = await importsFrom(dependency, visited);
    for (const item of nested.external) external.add(item);
    for (const item of nested.deferred) deferred.add(item);
  }
  return { external, deferred };
}

// classification/uncertain: service-composition/integration — statically analyses the built dist import graph without running the service; would detail/unit over build output fit better?
it(
  'keeps production HTTP and storage clients behind the post-SDK dynamic import',
  serviceCompositionTests,
  async () => {
    const bootstrap = await importsFrom(resolve('dist/index.mjs'));
    const instrumentedClients = ['fastify', '@aws-sdk/client-s3', 'nats', 'pg'];
    for (const client of instrumentedClients) expect(bootstrap.external.has(client)).toBe(false);
    const deferredClients = new Set<string>();
    for (const deferred of bootstrap.deferred) {
      for (const client of (await importsFrom(deferred)).external) deferredClients.add(client);
    }
    for (const client of instrumentedClients) expect(deferredClients.has(client)).toBe(true);
    // Native Inspection workers are sibling artifacts resolved beside their bundled callers.
    for (const worker of [
      'inspect-worker',
      'rendition-worker',
      'hdr-webp-worker',
      'hdr-sdr-still-worker',
      'gain-map-base-worker',
      'gain-map-crop-worker',
      'supplementary-worker',
    ])
      expect(await readFile(`dist/${worker}.mjs`, 'utf8')).toContain('sharp');
  }
);

it(
  'identifies its capability and rendition code in the built service',
  serviceCompositionTests,
  async () => {
    const files = (await readdir('dist')).filter((name) => name.endsWith('.mjs'));
    const built = await Promise.all(files.map((name) => readFile(`dist/${name}`, 'utf8')));
    expect(built.join('')).toContain(`capabilityCode: "${await capabilityCode(process.cwd())}"`);
    expect(built.join('')).toContain(`renditionCode: "${await renditionCode(process.cwd())}"`);
  }
);

it('starts image workers without the service runtime', serviceCompositionTests, async () => {
  const workers = (await readdir('dist')).filter((name) => name.endsWith('-worker.mjs')).sort();
  expect(workers).toEqual([
    'gain-map-base-worker.mjs',
    'gain-map-crop-worker.mjs',
    'hdr-sdr-still-worker.mjs',
    'hdr-webp-worker.mjs',
    'inspect-worker.mjs',
    'rendition-worker.mjs',
    'supplementary-worker.mjs',
  ]);
  // The rendition code covers exactly these.
  expect(
    Object.keys(imageWorkers(process.cwd()))
      .map((name) => `${name}.mjs`)
      .sort()
  ).toEqual(workers);
  const libraries = await Promise.all(
    workers.map(async (name) => {
      const visited = new Set<string>();
      const external = new Set<string>();
      const pending = [resolve('dist', name)];
      for (let next = pending.shift(); next; next = pending.shift()) {
        const graph = await importsFrom(next, visited);
        for (const item of graph.external) external.add(item);
        for (const target of graph.deferred) if (!visited.has(target)) pending.push(target);
      }
      return [name, [...external].filter((module) => !module.startsWith('node:')).sort()] as const;
    })
  );
  // Each image starts a new process, so every library here delays every image.
  expect(Object.fromEntries(libraries)).toEqual(
    Object.fromEntries(workers.map((name) => [name, ['sharp', 'zod']]))
  );
});
