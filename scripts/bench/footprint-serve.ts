import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { BACKEND_BUNDLE } from "../../src/backend/app/host/backend-entry.js";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";

export const profile = "development";
export const clonePrefix = "relay-footprint-";
const config = new URL("../../src/backend/app/config/runtime-isolation.ts", import.meta.url).href;
const cli = new URL("../../src/cli.ts", import.meta.url).href;

/** Pins the workspace to the clone (a JavaScript expression, so one build serves every clone) and runs the clone's normal quit backup inside its lifetime lock before the clone is deleted; other modules pass through. */
export function applyLaunchSeams(workspace: string, url: string, source: string): string {
  const replace = (text: string, seam: RegExp, replacement: string) => {
    if (text.split(seam).length !== 2) throw new Error("footprint-launch-seam-changed");
    return text.replace(seam, replacement);
  };
  if (url === config) {
    return replace(source, /return installedApplicationDataWorkspace\(host \?\? currentApplicationDataHostFacts\(\), profile\);/u,
      `if (host === undefined && profile === runtimeProfile) return ${workspace};\nreturn installedApplicationDataWorkspace(host ?? currentApplicationDataHostFacts(), profile);`);
  }
  if (url !== cli) return source;
  return replace(replace(source, /\bimport\s*\{\s*detachedShutdownBackup(?=\s*\})/u, "import { backupRegisteredPeopleAtCleanShutdown"),
    /shutdownBackup:\s*detachedShutdownBackup\(productionWorkerLaunch\(REPOSITORY_ROOT,\s*(?:undefined|void 0),\s*options\.frontend\s*===\s*"vite-dev"\)\)/u,
    "shutdownBackup: backupRegisteredPeopleAtCleanShutdown");
}

export async function refuseKeychainWrites() {
  const { Entry } = await import("@napi-rs/keyring");
  const refuseKeychainWrite = (): never => { throw new Error("footprint-keychain-write-refused"); };
  Entry.prototype.setPassword = refuseKeychainWrite;
  Entry.prototype.deletePassword = refuseKeychainWrite;
}

/** The benchmark's backend child: the production dashboard entry, bound to one disposable clone. */
export async function serveClone(workspace: string) {
  if (process.send === undefined || dirname(workspace) !== realpathSync(tmpdir())
    || !basename(workspace).startsWith(clonePrefix) || realpathSync(workspace) !== workspace) {
    throw new Error("footprint-backend-clone-required");
  }
  try {
    const { applicationDataWorkspace, runtimeProfile } = await import("../../src/backend/app/config/runtime-isolation.js");
    if (runtimeProfile !== profile || applicationDataWorkspace() !== workspace) throw new Error("footprint-clone-binding-unproved");
    const { runSecureEnvironmentEntrypoint } = await import("../dev/secure-env-bootstrap.js");
    await runSecureEnvironmentEntrypoint(["cli", "dashboard", "--prod"]);
  } finally {
    if (process.connected) process.disconnect?.();
  }
}

// The built serve bundle has its seams applied at build time, so it starts here without a loader.
if (BACKEND_BUNDLE) {
  try {
    process.env[RUNTIME_PROFILE_ENV] = profile;
    await refuseKeychainWrites();
    await serveClone(process.argv[2] ?? "");
  } catch (error) {
    process.stderr.write(`${error instanceof Error && /^footprint-[\w-]+$/u.test(error.message) ? error.message : "footprint-benchmark-failed"}\n`);
    process.exitCode = 1;
  }
}
