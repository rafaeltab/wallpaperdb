#!/usr/bin/env node
// Compiles one part of a service to dist/compiled, unbundled (ADR 0016):
//   test  before Stryker starts, so Stryker reads the compiled tests as input;
//   src   as Stryker's buildCommand, on the instrumented source in its sandbox.
import { globSync } from "node:fs";
import { build } from "esbuild";

const part = process.argv[2];
if (part !== "src" && part !== "test")
	throw new Error("Usage: wallpaperdb-mutation-compile <src|test>");

await build({
	entryPoints: globSync(`${part}/**/*.{ts,mts}`),
	outbase: ".",
	outdir: "dist/compiled",
	bundle: false,
	format: "esm",
	platform: "node",
	target: "node22",
	logLevel: "warning",
});
