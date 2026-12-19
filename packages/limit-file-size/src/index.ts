export {
	type BaselineOptions,
	type BaselineResult,
	baseline,
} from "./baseline.ts";
export type { Baseline } from "./baseline-file.ts";
export {
	type BaselineChange,
	type CheckOptions,
	type CheckResult,
	check,
	type Violation,
} from "./check.ts";
export {
	defineConfig,
	type LoadConfigOptions,
	type LoadedConfig,
	loadConfig,
} from "./config.ts";
export { LimitFileSizeError } from "./error.ts";
export type { Metric } from "./measure.ts";
export type {
	BaselineFormat,
	Config,
	Limits,
	Rule,
	Scope,
} from "./options.ts";
