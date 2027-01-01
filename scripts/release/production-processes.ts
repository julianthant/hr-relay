import { execFileSync, spawnSync } from "node:child_process";
import { observePid } from "../../src/backend/storage/admission/process-identity.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { bindLauncherLock, closeServer, holdsLauncherBind } from "../dev/launcher-bind.js";

const productionLauncherPort = runtimeProfiles.production.launcherLockPort;
const observationTimeoutMs = 5000;

export async function acquireProductionLauncherLock() {
  const server = await bindLauncherLock(productionLauncherPort);
  if (server === undefined) return undefined;
  return { server, isHeld: () => holdsLauncherBind(server, productionLauncherPort), close: () => closeServer(server) };
}

function processRow(pid: string) {
  const numericPid = Number(pid);
  if (!/^[1-9]\d*$/u.test(pid) || numericPid > 0x7fff_ffff) throw new Error("Invalid production process PID.");
  const result = spawnSync("/bin/ps", ["-p", pid, "-o", "ppid=", "-o", "lstart="], {
    encoding: "utf8", env: { LANG: "C", LC_ALL: "C", TZ: "UTC" }, timeout: observationTimeoutMs,
  });
  if (result.error !== undefined) throw result.error;
  const row = /^(\d+) +([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/u.exec(result.stdout.trim());
  if (result.status !== 0 || result.stderr !== "" || row === null || !Number.isFinite(Date.parse(`${row[2]} UTC`))) {
    throw new Error("Could not prove production process start identity.");
  }
  return { pid: numericPid, parent: row[1], started: row[2] };
}

function readQuitProcesses(backend: string, checkout: string) {
  const child = processRow(backend);
  const result = spawnSync("/usr/sbin/lsof", ["-nP", `-tiTCP:${productionLauncherPort}`, "-sTCP:LISTEN"], {
    encoding: "utf8", timeout: observationTimeoutMs,
  });
  if (result.error !== undefined) throw result.error;
  const owner = result.stdout.trim();
  if (result.status !== 0 || result.stderr !== "" || owner !== child.parent) {
    throw new Error("Could not prove the dashboard launcher's lock ownership.");
  }
  const launcher = processRow(owner);
  const cwd = execFileSync("lsof", ["-a", "-p", owner, "-d", "cwd", "-Fn"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: observationTimeoutMs,
  }).trim().split("\n").at(-1);
  if (cwd !== `n${checkout}`) throw new Error("Could not prove the production launcher identity.");
  return { backend: child, launcher };
}

export function captureQuitProcesses(backend: string, checkout: string) {
  const captured = readQuitProcesses(backend, checkout);
  return {
    assertCurrent() {
      const current = readQuitProcesses(backend, checkout);
      if (current.backend.started !== captured.backend.started || current.launcher.pid !== captured.launcher.pid
        || current.launcher.started !== captured.launcher.started) {
        throw new Error("The production dashboard process identity changed.");
      }
    },
    exited() {
      return observePid(captured.backend.pid).state === "gone" && observePid(captured.launcher.pid).state === "gone";
    },
  };
}
