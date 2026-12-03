export interface SurvivorSearch {
	limit: number;
	deferredFiles?: string[];
	unitSurvivors?: string[];
}

export function parseSurvivorLimit(
	value: string | undefined,
	packages: string[] | undefined,
) {
	if (value === undefined) return undefined;
	if (
		!/^\d+$/.test(value) ||
		!Number.isSafeInteger(Number(value)) ||
		Number(value) < 1
	)
		throw new Error("--survivors requires a positive integer");
	if (packages?.length !== 1)
		throw new Error(
			"--survivors requires one workspace. Pass PACKAGE=<workspace> to Make.",
		);
	return Number(value);
}

/** Count only tested survivors whose last applicable stage has finished. */
export class SurvivorShortlist {
	readonly ids: string[] = [];
	private readonly deferredFiles: Set<string>;
	private readonly unitSurvivors: Set<string>;
	private readonly limit: number;

	constructor({ limit, deferredFiles, unitSurvivors }: SurvivorSearch) {
		this.limit = limit;
		this.deferredFiles = new Set(deferredFiles);
		this.unitSurvivors = new Set(unitSurvivors);
	}

	consider(result: {
		id: string;
		file: string;
		status: string;
		testsCompleted?: number;
	}) {
		if (this.ids.length >= this.limit || this.deferredFiles.has(result.file))
			return false;
		const survived =
			result.status === "Survived" && (result.testsCompleted ?? 0) > 0;
		const survivedUnit =
			result.status === "NoCoverage" && this.unitSurvivors.has(result.id);
		if ((!survived && !survivedUnit) || this.ids.includes(result.id))
			return false;
		this.ids.push(result.id);
		return this.ids.length === this.limit;
	}
}
