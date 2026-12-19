/** A usage, configuration or Git failure, as opposed to a size violation. */
export class LimitFileSizeError extends Error {
	override name = "LimitFileSizeError";
}
