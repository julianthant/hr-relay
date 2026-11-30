import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import process from "node:process";
import { URL } from "node:url";

// Loaded through NODE_OPTIONS with ?workspace=<path>: binds only the sidecar backend to a disposable signed-out workspace.
if (process.versions.electron === undefined && process.argv[1]?.endsWith("/scripts/dev/relay-backend.ts")) {
  const workspace = new URL(import.meta.url).searchParams.get("workspace");
  if (workspace === null || realpathSync(workspace) !== workspace || basename(workspace) !== "Relay-staging"
    || !basename(dirname(workspace)).startsWith("relay-electron-") || dirname(dirname(workspace)) !== realpathSync(tmpdir())) {
    throw new Error("electron-fixture-workspace-refused");
  }
  const { register } = await import("tsx/esm/api");
  register();
  const isolation = await import(new URL("../../../src/backend/app/config/runtime-isolation.ts", import.meta.url).href);
  isolation.useCopySigninFixtureWorkspace(workspace);
  if (isolation.applicationDataWorkspace() !== workspace) throw new Error("electron-fixture-binding-unproved");
  // A live descendant that, like a worker, the shell must not leave behind.
  spawn("/bin/sleep", ["600"], { stdio: "ignore" }).unref();
  // Playwright starts Chromium in its own process group, out of reach of the shell's group kill.
  if (new URL(import.meta.url).searchParams.has("browser")) await (await import("playwright")).chromium.launch();
}
