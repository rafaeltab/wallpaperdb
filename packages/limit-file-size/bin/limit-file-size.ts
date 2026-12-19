#!/usr/bin/env node
import { runCli } from "../src/cli.ts";

const { exitCode, stdout, stderr } = runCli(
	process.argv.slice(2),
	process.cwd(),
);
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exitCode;
