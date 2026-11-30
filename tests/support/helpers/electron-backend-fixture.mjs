import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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
  // A stop that ends without the backend's clean-stop receipt.
  if (new URL(import.meta.url).searchParams.has("failStop")) {
    process.on("message", message => { if (message?.type === "relay-dashboard-stop") process.exit(1); });
  }
  // A live descendant that, like a worker, the shell must not leave behind.
  spawn("/bin/sleep", ["600"], { stdio: "ignore" }).unref();
  // Started as Playwright starts it: its own process group, out of reach of the shell's group kill, tied by a pipe.
  const browser = new URL(import.meta.url).searchParams.get("browser");
  if (browser !== null) {
    spawn(browser, ["--headless", "--remote-debugging-pipe", "--no-first-run", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(dirname(workspace), "chromium")}`, "about:blank"],
      { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }).unref();
  }
}
