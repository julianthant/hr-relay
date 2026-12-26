import { once } from "node:events";
import { startOwnedChild } from "./owned-child.js";
import { resolve } from "node:path";

export const profileId = "6b0e0c36-6a8b-4f6b-9a39-0b6d2b9a1e11";

export function jobRequest(root: string, mode: string) {
  return {
    command: process.execPath, cwd: process.cwd(), environment: process.env,
    args: ["--import", "tsx", resolve("tests/support/processes/windows-job.ts"), root, mode],
  };
}

export function startJobFixture(backendRoot?: string) {
  return startOwnedChild({
    command: process.execPath,
    args: backendRoot === undefined ? ["-e", "setTimeout(() => process.exit(1), 90000)"] : jobRequest(backendRoot, "backend").args,
    stdio: backendRoot === undefined ? "pipe" : "ipc",
    readyMs: 20_000,
    stopMs: 100,
    async ready(child, signal) {
      if (backendRoot !== undefined) await once(child, "message", { signal });
    },
  });
}
