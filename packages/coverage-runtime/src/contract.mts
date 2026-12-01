import type { FileCoverageData } from "istanbul-lib-coverage";
export type Report = Record<string, FileCoverageData>;
export type SourceIdentities = Record<string, string>;
export interface TierIdentity {
	id: string;
	workspace: string;
	coverage: boolean;
}
export interface Tier extends TierIdentity {
	runtime: string;
	script: string;
	config: string;
	args: string[];
	containers: boolean;
}
export interface Receipt {
	identity: string;
	id: string;
	revision: string;
	coverage: boolean;
	passed: boolean;
	workspace: string;
	sourceHashes: SourceIdentities;
	raw: Report | null;
	rawHash: string;
}
export interface AttemptDetails {
	config: string;
	id: string;
}

export interface Generation {
	attempt: string;
	status: "running" | "success" | "failed";
	workspaces: string[];
	outputs: {
		id: string;
		workspace: string;
		path: string;
		sha256: string;
		rawReport: string;
	}[];
	sourceHashes: SourceIdentities;
	scope: string;
}
