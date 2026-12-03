import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { atomicJson } from "./mutation-checkpoint.ts";
import { runStage } from "./mutation-stage.ts";

type StageRequest = Omit<
	Parameters<typeof runStage>[0],
	"signal" | "shouldCancel"
>;

export async function executeCiStage(file: string) {
	const request: StageRequest = JSON.parse(readFileSync(file, "utf8"));
	if (process.cwd() !== resolve(request.root, request.workspace))
		throw new Error("Mutation stage was dispatched to the wrong workspace");

	const cancellation = new AbortController();
	const cancel = () => cancellation.abort();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	try {
		const result = await runStage({
			...request,
			signal: cancellation.signal,
			shouldCancel: () => cancellation.signal.aborted,
		});
		atomicJson(`${file}.result`, { summary: result.summary });
	} finally {
		process.removeListener("SIGINT", cancel);
		process.removeListener("SIGTERM", cancel);
	}
}
