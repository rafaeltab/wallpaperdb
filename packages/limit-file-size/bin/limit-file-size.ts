#!/usr/bin/env node
import { runCli } from "../src/cli.ts";

const { exitCode, stdout, stderr } = await runCli(
	process.argv.slice(2),
	process.cwd(),
	{
		env: process.env,
		isTerminal: process.stdout.isTTY === true,
	},
);
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exitCode;
