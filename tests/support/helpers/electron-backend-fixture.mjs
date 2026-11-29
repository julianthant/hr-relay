import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";

// Loaded through NODE_OPTIONS: binds only the sidecar backend to a disposable signed-out workspace.
if (process.versions.electron === undefined && process.argv[1]?.endsWith("/scripts/dev/relay-backend.ts")) {
  const workspace = process.env.RELAY_TEST_ELECTRON_WORKSPACE;
  if (workspace === undefined || realpathSync(workspace) !== workspace || basename(workspace) !== "Relay-staging"
    || !basename(dirname(workspace)).startsWith("relay-electron-") || dirname(dirname(workspace)) !== realpathSync(tmpdir())) {
    throw new Error("electron-fixture-workspace-refused");
  }
  const { register } = await import("tsx/esm/api");
  register();
  const isolation = await import(new URL("../../../src/backend/app/config/runtime-isolation.ts", import.meta.url).href);
  isolation.useCopySigninFixtureWorkspace(workspace);
  if (isolation.applicationDataWorkspace() !== workspace) throw new Error("electron-fixture-binding-unproved");
}
