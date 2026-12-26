import type { ChildProcess } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { installedApplicationDataWorkspace } from "../../src/backend/app/config/launch-workspace.js";
import { windowsLocalApplicationData } from "../../src/models/config/secrets.js";

export function checkedLocalAppData(parent?: NodeJS.ProcessEnv) {
  const localAppData = windowsLocalApplicationData(parent);
  if (process.platform !== "win32") return localAppData;
  installedApplicationDataWorkspace({ platform: "win32", localAppData }, "development");
  if (!localAppData || localAppData !== windowsLocalApplicationData() || !statSync(localAppData).isDirectory() || realpathSync.native(localAppData) !== localAppData) {
    throw new Error("invalid-local-appdata");
  }
  return localAppData;
}

export function ownedNodeArgs(args: readonly string[]) {
  if (process.platform !== "win32") return args;
  return [`--import=${new URL("./windows-child-job.ts", import.meta.url).href}`, ...args];
}

export function stopDevelopmentChild(child: ChildProcess, signal: NodeJS.Signals, backend: boolean) {
  if (process.platform === "win32" && backend && child.connected) {
    child.disconnect();
    return false;
  }
  return child.kill(signal);
}
