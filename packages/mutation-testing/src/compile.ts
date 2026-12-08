#!/usr/bin/env node
// Compiles one part of a service to its compiled output, unbundled (ADR 0016):
//   test  before Stryker starts, so Stryker reads the compiled tests as input;
//   src   as Stryker's buildCommand, on the instrumented source in its sandbox.
import { globSync } from "node:fs";
import { build } from "esbuild";
import { compiledExtensions, compiledOutput } from "./paths.ts";

const part = process.argv[2];
if (part !== "src" && part !== "test")
	throw new Error("Usage: wallpaperdb-mutation-compile <src|test>");

async function compile(extension: string, compiledExtension: string) {
	const entryPoints = globSync(`${part}/**/*.${extension}`);
	if (entryPoints.length === 0) return;
	await build({
		entryPoints,
		outbase: ".",
		outdir: compiledOutput,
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
