import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { join, win32 } from "node:path";
import { currentGeneration } from "../scripts/build/output-lock.ts";
import { windowsLocalApplicationData, WORKER_PROCESS_MECHANIC_KEYS, workerBootstrapEnvironment } from "../src/models/config/secrets.ts";

function windowsBackendEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const local = windowsLocalApplicationData(parent);
  if (!local || !/^[a-z]:\\/iu.test(local) || win32.resolve(local) !== local || !statSync(local, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("LOCALAPPDATA must point to an existing Windows local data folder.");
  }
  const bootstrap = workerBootstrapEnvironment(parent);
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: local };
  for (const key of WORKER_PROCESS_MECHANIC_KEYS) {
    if (bootstrap[key] !== undefined) env[key] = bootstrap[key];
  }
  return env;
}

export function prepareWindowsBackend(resources: string, parent: NodeJS.ProcessEnv = process.env) {
  const node = join(resources, "node", "node.exe");
  const folder = join(resources, "relay");
  if (!statSync(node, { throwIfNoEntry: false })?.isFile()) throw new Error("The installed app is missing node.exe.");
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error("The installed relay folder is missing or invalid.");
  const root = realpathSync(folder);
  const generation = currentGeneration(join(root, "dist", "backend"));
  const entry = generation && join(generation, "relay-backend.js");
  if (!entry || !statSync(entry, { throwIfNoEntry: false })?.isFile()) throw new Error("The installed app is missing its backend.");
  const env = windowsBackendEnvironment(parent);
  return () => spawn(node, [entry], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
}
