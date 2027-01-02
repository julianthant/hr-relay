import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createWindowsJob, spawnInWindowsJob } from "../src/backend/runtime/windows-job.ts";
import type { App } from "electron";
import { existingWindowsLocalFolder } from "../src/backend/app/config/windows-local-data.ts";
import { currentGeneration } from "../scripts/build/output-lock.ts";
import { HOST_PRIMARY_DISPLAY_ENV } from "../src/models/config/host-display.ts";
import { windowsLocalApplicationData, WORKER_PROCESS_MECHANIC_KEYS, workerBootstrapEnvironment } from "../src/models/config/secrets.ts";

function localFolder(parent?: NodeJS.ProcessEnv): string {
  const local = windowsLocalApplicationData(parent);
  const message = "Set LOCALAPPDATA to an existing folder on a local drive.";
  try {
    if (local !== undefined && existingWindowsLocalFolder(local)) return local;
  } catch (cause) {
    throw new Error(message, { cause });
  }
  throw new Error(message);
}

function windowsBackendEnvironment(parent?: NodeJS.ProcessEnv) {
  const local = localFolder(parent);
  const bootstrap = workerBootstrapEnvironment(parent);
  const env: NodeJS.ProcessEnv = { LOCALAPPDATA: local, NODE_V8_COVERAGE: undefined, NODE_OPTIONS: undefined };
  for (const key of WORKER_PROCESS_MECHANIC_KEYS) {
    if (bootstrap[key] !== undefined) env[key] = bootstrap[key];
  }
  return { env, data: join(local, "Relay", "electron") };
}

export function prepareWindowsBackend(resources: string, parent?: NodeJS.ProcessEnv) {
  const node = join(resources, "node", "node.exe");
  const folder = join(resources, "relay");
  if (!statSync(node, { throwIfNoEntry: false })?.isFile()) throw new Error("The installed app is missing node.exe.");
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error("The installed relay folder is missing or invalid.");
  const root = realpathSync(folder);
  const generation = currentGeneration(join(root, "dist", "backend"));
  const entry = generation && join(generation, "relay-backend.js");
  if (!generation || !entry || !statSync(entry, { throwIfNoEntry: false })?.isFile()) throw new Error("The installed app is missing its backend.");
  const { env, data } = windowsBackendEnvironment(parent);
  const gate = pathToFileURL(join(generation, "windows-worker-job.js"));
  const start = (display: string) => spawnInWindowsJob(createWindowsJob(), () => spawn(node, [`--import=${gate.href}`, entry], {
    cwd: root, env: { ...env, [HOST_PRIMARY_DISPLAY_ENV]: display }, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc", "pipe"],
  }), "worker");
  return { data, start };
}

export function prepareWindowsHost(app: App) {
  app.setName("Relay");
  if (app.commandLine.hasSwitch("user-data-dir")) throw new Error("Start Relay without the user-data-dir switch.");
  const { data, start } = prepareWindowsBackend(process.resourcesPath);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  app.setPath("userData", data);
  app.setPath("sessionData", data);
  if (!app.requestSingleInstanceLock()) return "blocked";
  const path = join(data, "backend.log");
  const log = createWriteStream(path, { fd: openSync(path, "w", 0o600) });
  return { start, log, path, iconPath: join(process.resourcesPath, "relay", "src", "dashboard", "surfaces", "shell", "baton-app-icon.svg") };
}
