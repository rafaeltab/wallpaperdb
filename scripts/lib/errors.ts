function property(caught: unknown, key: string) {
	return typeof caught === "object" && caught !== null && key in caught
		? Reflect.get(caught, key)
		: undefined;
}

export function errorCode(caught: unknown) {
	const code = property(caught, "code");
	return typeof code === "string" ? code : undefined;
}

export function errorStatus(caught: unknown) {
	const status = property(caught, "status");
	return typeof status === "number" ? status : undefined;
}

export function errorPhase(caught: unknown) {
	const phase = property(caught, "phase");
	return typeof phase === "string" ? phase : undefined;
}

export function errorMessage(caught: unknown) {
	return caught instanceof Error ? caught.message : String(caught);
}
