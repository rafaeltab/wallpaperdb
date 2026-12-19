import fs from "node:fs";

/** The version in this package's manifest. */
export const packageVersion: string = JSON.parse(
	fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
