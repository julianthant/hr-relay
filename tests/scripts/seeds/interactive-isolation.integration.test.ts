import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { workerBootstrapEnvironment } from "../../../src/models/config/secrets.js";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const preload = new URL("../../../scripts/seeds/interactive-preload.ts", import.meta.url).href;
const at = (path: string) => JSON.stringify(new URL(`../../../${path}`, import.meta.url).href);

function run(args: readonly string[]) {
  return spawnSync(process.execPath, ["--conditions=development", "--import", preload, ...args], { cwd: root, encoding: "utf8",
    env: { ...workerBootstrapEnvironment(), RELAY_RUNTIME_PROFILE: "development" } });
}
const evaluate = (script: string) => run(["--input-type=module", "--eval", script]);
const attempt = (call: string) => `try { await (${call}); console.log("allowed"); } catch (error) { console.log((error.cause ?? error).message); }`;

it.each([
  ["an outside address", 'fetch("http://192.0.2.1/")', "interactive-rehearsal-network-refused"],
  ["an outside name", 'fetch("https://nominatim.example.test/")', "interactive-rehearsal-network-refused"],
  ["the installed Relay", 'fetch("http://127.0.0.1:" + (await import(PORTS)).runtimeProfiles.production.backendPort)', "interactive-rehearsal-network-refused"],
  ["a local socket file",
    'new Promise((resolve, reject) => import("node:net").then(net => net.connect("/tmp/agent.sock").on("connect", resolve).on("error", reject)))',
    "interactive-rehearsal-network-refused"],
  ["a name lookup", 'import("node:dns/promises").then(dns => dns.resolve4("example.test"))', "interactive-rehearsal-network-refused"],
  ["a shell", 'import("node:child_process").then(child => child.execSync("true"))', "interactive-rehearsal-command-refused"],
  ["a program", 'import("node:child_process").then(child => child.spawn("open", ["https://example.test"]))', "interactive-rehearsal-command-refused"],
  ["an unguarded Node process", 'import("node:child_process").then(child => child.spawn(process.execPath, ["script.js"]))', "interactive-rehearsal-command-refused"],
  ["the system keychain", 'import("@napi-rs/keyring").then(keychain => new keychain.Entry("relay", "probe"))', "interactive-rehearsal-keychain-refused"],
])("refuses %s inside the rehearsal process", (_title, call, message) => {
  const result = evaluate(attempt(call.replace("PORTS", at("src/models/config/define-runtime-isolation.ts"))));
  assert.equal(result.stdout.trim(), message, result.stderr);
});

it("keeps the refusals in a forked child and a worker thread", () => {
  const probe = 'fetch("http://192.0.2.1/").catch(error => console.log(error.cause.message))';
  const result = evaluate(`import { spawn } from "node:child_process"; import { once } from "node:events"; import { Worker } from "node:worker_threads";
    const { workerExecArgv } = await import(${at("src/backend/app/host/backend-entry.ts")});
    await once(spawn(process.execPath, [...workerExecArgv(), "--eval", ${JSON.stringify(probe)}], { stdio: "inherit" }), "close");
    await once(new Worker(${JSON.stringify(probe)}, { eval: true, execArgv: workerExecArgv() }), "exit");`);
  assert.equal(result.stdout.trim(), "interactive-rehearsal-network-refused\ninteractive-rehearsal-network-refused", result.stderr);
});

it("lets the rehearsal reach its own loopback server", () => {
  const result = evaluate(`import { createServer } from "node:http";
    const server = createServer((_request, response) => response.end("own")).listen(0, "127.0.0.1", async () => {
      console.log(await (await fetch("http://127.0.0.1:" + server.address().port)).text()); server.close(); server.closeAllConnections(); });`);
  assert.equal(result.stdout.trim(), "own", result.stderr);
});

it("refuses a worker for another workflow before it reads a store", () => {
  const result = run(["scripts/seeds/interactive-worker.ts", "1", "worker", "separations"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /interactive-rehearsal-workflow-refused/u);
});

it("refuses a dashboard whose folder carries no seeded store marker", () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-interactive-"));
  try {
    const launch = JSON.stringify({ backendPort: 41001, lockPort: 41002, frontendPort: 41003, storeDirectory: directory });
    const result = spawnSync(process.execPath, ["--conditions=development", "--import", preload, "scripts/seeds/interactive-dashboard.ts"], { cwd: root,
      encoding: "utf8", env: { ...workerBootstrapEnvironment(), RELAY_RUNTIME_PROFILE: "development", RELAY_SEEDED_LAUNCH: launch } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /\.relay-seeded-store/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
