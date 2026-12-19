import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The user's WallpaperDB secrets file, preferring `secrets.env` over the legacy `secret.env`. */
export function resolveSecretEnvPath(env: NodeJS.ProcessEnv = process.env) {
	const directory = join(
		env.XDG_CONFIG_HOME || join(homedir(), ".config"),
		"wallpaperdb",
	);
	const primary = join(directory, "secrets.env");
	const legacy = join(directory, "secret.env");
	if (existsSync(primary)) return primary;
	if (existsSync(legacy)) return legacy;
	return primary;
}
