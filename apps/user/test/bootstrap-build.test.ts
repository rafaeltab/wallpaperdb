import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import sharp from 'sharp';
import { expect, it } from 'vitest';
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
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const dependency = node.moduleSpecifier.text;
      if (dependency.startsWith('.')) dependencies.push(resolve(dirname(file), dependency));
      else external.add(dependency);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const target = node.arguments[0];
      if (target && ts.isStringLiteral(target) && target.text.startsWith('.')) {
        deferred.add(resolve(dirname(file), target.text));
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
    // The process encoder remains a sibling artifact after chunking.
    expect(await readFile('dist/picture-encoder.mjs', 'utf8')).toContain('sharp');
    const encoded = await sharp({
      create: { width: 2, height: 3, channels: 3, background: '#22aa55' },
    })
      .png()
      .toBuffer();
    const result = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          'dist/picture-encoder.mjs',
          JSON.stringify({
            maxBytes: 10000,
            maxPixels: 1000,
            maxDecodedBytes: 10000,
            policy: {
              output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
              maxOutputBytes: 10000,
              acceptedSourceFormats: ['image/jpeg', 'image/png', 'image/webp'],
              animation: { available: false },
              encoding: { staticQuality: 85, animationQuality: 85 },
            },
          }),
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const output: Buffer[] = [];
      const errors: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0
          ? resolve(Buffer.concat(output).toString())
          : reject(new Error(Buffer.concat(errors).toString()))
      );
      child.stdin.end(encoded);
    });
    const processed = JSON.parse(result);
    expect(processed).toMatchObject({
      _tag: 'Processed',
      picture: { mimeType: 'image/webp', width: 512, height: 512 },
    });
    expect(await sharp(Buffer.from(processed.picture.bytes, 'base64')).metadata()).toMatchObject({
      format: 'webp',
      width: 512,
      height: 512,
    });
  }
);
