#!/usr/bin/env node
// Compiles one part of a service for mutation testing, unbundled (ADR 0016):
//   test  before Stryker starts, so Stryker reads the compiled tests as input;
//   src   as Stryker's buildCommand, on the instrumented source in its sandbox.
import { cpSync, globSync, rmSync } from "node:fs";
import { extname } from "node:path";
import { build } from "esbuild";
import { compiledExtensions, mutationOutput } from "./paths.ts";

const part = process.argv[2];
if (part !== "src" && part !== "test")
	throw new Error("Usage: wallpaperdb-mutation-compile <src|test>");

const output = `${mutationOutput}/${part}`;
// An earlier run's output would keep deleted files alive.
rmSync(output, { recursive: true, force: true });

async function compile(extension: string, compiledExtension: string) {
	const entryPoints = globSync(`${part}/**/*.${extension}`);
	if (entryPoints.length === 0) return;
	await build({
		entryPoints,
		outbase: ".",
		outdir: mutationOutput,
		outExtension: { ".js": compiledExtension },
		bundle: false,
		format: "esm",
		platform: "node",
		target: "node22",
		logLevel: "warning",
	});
}

await Promise.all(
	Object.entries(compiledExtensions).map(([extension, compiledExtension]) =>
		compile(extension, compiledExtension),
	),
);
// Files read from beside the compiled code, such as test fixtures.
cpSync(part, output, {
	recursive: true,
	filter: (source) => !(extname(source).slice(1) in compiledExtensions),
});
