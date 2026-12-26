import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { windowsJobEnvironment } from "../../../models/config/secrets.js";
import { backendEntry } from "../../app/host/backend-entry.js";
import { createWindowsJob, spawnInWindowsJob } from "../windows-job.js";

export function spawnBrowserLauncher(command: string, args: string[]) {
  const entry = backendEntry(new URL("../../app/host/windows-worker-job.js", import.meta.url));
  return spawn(process.execPath, [fileURLToPath(entry), command, ...args], {
    env: windowsJobEnvironment(),
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe", "pipe"], windowsHide: true, detached: false,
  });
}

export function spawnSharedWindowsBrowser(command: string, args: string[]) {
  const job = spawnInWindowsJob(createWindowsJob(), () => spawnBrowserLauncher(command, args), "browser");
  return { child: job.child, job };
}
