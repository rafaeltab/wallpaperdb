import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect } from "@playwright/test";

const run = promisify(execFile);

/**
 * Operator actions on this stack's Asset service container: a restart, a stop, and activating
 * a configuration as an operator does. The replacement configuration drops one wallpaper target,
 * which changes the materialization revision and nothing that decides delivery.
 */
async function assetContainer() {
  const project = process.env.COMPOSE_PROJECT_NAME;
  if (!project)
    throw new Error(
      "COMPOSE_PROJECT_NAME must name the E2E stack's Compose project",
    );
  const { stdout } = await run("docker", [
    "ps",
    "-q",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--filter",
    "label=com.docker.compose.service=asset",
  ]);
  const [id, ...others] = stdout.split("\n").filter(Boolean);
  if (!id || others.length > 0)
    throw new Error(`Expected one running Asset container in ${project}`);
  return id;
}

async function expectHealthy(id: string) {
  await expect
    .poll(
      async () =>
        (
          await run("docker", ["inspect", "-f", "{{.State.Health.Status}}", id])
        ).stdout.trim(),
      { timeout: 180000, intervals: [1000] },
    )
    .toBe("healthy");
}

export async function restartAssetService() {
  const id = await assetContainer();
  await run("docker", ["restart", id], { timeout: 120000 });
  await expectHealthy(id);
}

/** Runs `during` while the Asset service is stopped, and starts it again afterwards. */
export async function withAssetServiceStopped(during: () => Promise<void>) {
  const id = await assetContainer();
  await run("docker", ["stop", id], { timeout: 120000 });
  try {
    await during();
  } finally {
    await run("docker", ["start", id], { timeout: 120000 });
    await expectHealthy(id);
  }
}

const replacement = `
const fs = require("node:fs");
const authority = JSON.parse(fs.readFileSync(process.env.ASSET_AUTHORITY_FILE, "utf8"));
authority.assetTypes.wallpaper.materialization.renditions.pop();
fs.writeFileSync("/tmp/replacement-authority.json", JSON.stringify(authority));
`;

/** Activates the configuration with one wallpaper target fewer, or the mounted one again. */
export async function activateConfiguration(which: "replacement" | "original") {
  const activate =
    which === "replacement"
      ? `node -e '${replacement}' && pnpm --silent authority:operator activate --authority-file /tmp/replacement-authority.json`
      : "pnpm --silent authority:operator activate";
  await run(
    "docker",
    [
      "exec",
      "-w",
      "/app/apps/asset",
      await assetContainer(),
      "sh",
      "-c",
      activate,
    ],
    { timeout: 120000 },
  );
}
