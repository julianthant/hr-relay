import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";

// Loaded through NODE_OPTIONS with ?workspace=<path>&bundle=<generation folder>: lets only the test checkout's bundled sidecar bind a disposable signed-out workspace.
const entry = process.versions.electron === undefined ? process.argv[1] : undefined;
const parameters = new URL(import.meta.url).searchParams;
const bundle = parameters.get("bundle");
const bound = entry !== undefined && bundle !== null && dirname(entry) === bundle && ["relay-backend.js", "electron-binding-probe.js"].includes(basename(entry));
// A backend entry anywhere else, the shared dist/backend included, would start on the real staging workspace.
if (entry !== undefined && basename(entry).startsWith("relay-backend.") && !bound) throw new Error("electron-fixture-bundle-unbound");
if (bound) {
  const workspace = parameters.get("workspace");
  if (!/[/\\]dist[/\\]electron-test-[^/\\]+[/\\]dist[/\\]backend[/\\][a-f0-9]{64}$/u.test(bundle) || realpathSync(bundle) !== bundle) throw new Error("electron-fixture-bundle-unbound");
  if (workspace === null || realpathSync(workspace) !== workspace || basename(workspace) !== "Relay-staging"
    || !basename(dirname(workspace)).startsWith("relay-electron-") || dirname(dirname(workspace)) !== realpathSync(tmpdir())) {
    throw new Error("electron-fixture-workspace-refused");
  }
  // The bundle's own entry (tests/electron/bundle/fixture-binding.ts) applies this to its module instance and proves it.
  globalThis[Symbol.for("relay-electron-fixture-workspace")] = workspace;
}
if (bound && basename(entry) === "relay-backend.js") {
  const workspace = parameters.get("workspace");
  // A stop that ends without the backend's clean-stop receipt.
  if (parameters.has("failStop")) {
    process.on("message", message => { if (message?.type === "relay-dashboard-stop") process.exit(1); });
  }
  // A live descendant that, like a worker, the shell must not leave behind.
  spawn("/bin/sleep", ["600"], { stdio: "ignore" }).unref();
  // Started as Playwright starts it: its own process group, out of reach of the shell's group kill, tied by a pipe.
  const browser = parameters.get("browser");
  if (browser !== null) {
    spawn(browser, ["--headless", "--remote-debugging-pipe", "--no-first-run", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(dirname(workspace), "chromium")}`, "about:blank"],
      { detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }).unref();
  }
}
