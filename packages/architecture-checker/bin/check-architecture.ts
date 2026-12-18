#!/usr/bin/env node
import { runCli } from "../src/cli.ts";

const { exitCode, stdout, stderr } = runCli(
	process.argv.slice(2),
	process.cwd(),
);
if (stdout) console.log(stdout);
if (stderr) console.error(stderr);
process.exitCode = exitCode;
