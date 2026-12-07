import { afterEach, expect, it, vi } from "vitest";
import { runCommand } from "../src/utils.js";
import { drivenAdapterIntegrationTests } from "./helpers/tags.js";

function runNode() {
  return runCommand(process.execPath, ["-e", 'process.stdout.write("ready")'], process.cwd());
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([
  { configured: " 42 ", deadline: 42 },
  { configured: " ", deadline: 300_000 },
  { configured: "invalid", deadline: 300_000 },
  { configured: "-1", deadline: 300_000 },
])(
  "uses a $deadline ms deadline for timeout setting $configured",
  drivenAdapterIntegrationTests,
  async ({ configured, deadline }) => {
    vi.stubEnv("CRAP_TYPESCRIPT_COMMAND_TIMEOUT_MS", configured);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const result = runNode();
    const settled = vi.fn();
    void result.then(settled, settled);
    vi.advanceTimersByTime(deadline - 1);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    await expect(result).rejects.toThrow(`Command timed out after ${deadline}ms`);
  },
);

it(
  "allows a subprocess to finish without a deadline when the timeout is zero",
  drivenAdapterIntegrationTests,
  async () => {
    vi.stubEnv("CRAP_TYPESCRIPT_COMMAND_TIMEOUT_MS", "0");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const result = runNode();
    vi.advanceTimersByTime(300_000);

    await expect(result).resolves.toMatchObject({ exitCode: 0, stdout: "ready" });
  },
);
