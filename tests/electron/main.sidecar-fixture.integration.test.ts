import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, it } from "vitest";
import { BACKEND_BUILD_DIR, BACKEND_ENTRIES } from "../../src/backend/app/host/backend-entry.js";
import { publishedGeneration } from "../../scripts/dev/relay-start.js";
import { ELECTRON_FIXTURE_NODE_OPTIONS, electronCheckout, electronFixtureOptions } from "../support/helpers/electron-checkout.js";

let checkout: Awaited<ReturnType<typeof electronCheckout>>;
let root: string;
let workspace: string;

beforeAll(async () => {
  checkout = await electronCheckout();
  root = mkdtempSync(join(realpathSync(tmpdir()), "relay-electron-"));
  workspace = join(root, "Relay-staging");
  mkdirSync(workspace, { mode: 0o700 });
}, 120_000);
afterAll(() => { rmSync(checkout.root, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });

function run(entry: string, options: string | undefined, profile = "staging") {
  const env = Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => item[1] !== undefined && item[0] !== "NODE_OPTIONS"));
  return spawnSync(process.execPath, [entry], { encoding: "utf8", env: { ...env, RELAY_RUNTIME_PROFILE: profile, ...options === undefined ? {} : { NODE_OPTIONS: options } } });
}

it("builds a throwaway checkout whose shell copy finds its own private generation", () => {
  assert.equal(readFileSync(checkout.main, "utf8"), readFileSync(fileURLToPath(new URL("../../electron/main.ts", import.meta.url)), "utf8"));
  assert.equal(publishedGeneration(join(checkout.root, "dist", "backend")), checkout.generation, "where the copied shell looks");
  assert.notEqual(dirname(checkout.generation), BACKEND_BUILD_DIR);
  for (const name of [...Object.keys(BACKEND_ENTRIES), "electron-binding-probe"]) assert.ok(existsSync(join(checkout.generation, `${name}.js`)), name);
  const bundleFiles = new Set(["relay-backend.js"]);
  let carriesBinding = false;
  for (const file of bundleFiles) {
    const source = readFileSync(join(checkout.generation, "app", file), "utf8");
    if (source.includes("electron-fixture-workspace-unproved")) {
      carriesBinding = true;
      break;
    }
    for (const [, chunk] of source.matchAll(/\b(?:import|from) "\.\/(chunk-[\w-]+\.js)";$/gmu)) bundleFiles.add(chunk);
  }
  assert.equal(dirname(checkout.launchEntry), dirname(checkout.main));
  assert.ok(carriesBinding, "the sidecar entry carries the binding");
  assert.doesNotMatch(readFileSync(fileURLToPath(new URL("../../electron/main.ts", import.meta.url)), "utf8"), /tsx|relay-backend\.ts/u);
});

it("binds the bundle's own module instance to the disposable workspace", () => {
  const probe = run(join(checkout.generation, "electron-binding-probe.js"), electronFixtureOptions(workspace, checkout.generation));
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, workspace);
});

it("refuses every start that would leave a bundled backend on the real workspace", () => {
  const probe = join(checkout.generation, "electron-binding-probe.js"), backend = join(checkout.generation, "relay-backend.js");
  const refused = (result: ReturnType<typeof run>, reason: RegExp) => { assert.notEqual(result.status, 0); assert.match(result.stderr, reason); assert.equal(result.stdout, ""); };
  refused(run(probe, electronFixtureOptions(workspace, root)), /electron-fixture-workspace-unproved/u);
  refused(run(probe, undefined), /electron-fixture-workspace-unproved/u);
  refused(run(backend, undefined), /electron-fixture-workspace-unproved/u);
  refused(run(probe, electronFixtureOptions(workspace, checkout.generation), "production"), /copy-signin-target-refused/u);
  const elsewhere = join(root, "relay-backend.js");
  writeFileSync(elsewhere, "process.stdout.write('started');\n");
  refused(run(elsewhere, electronFixtureOptions(workspace, checkout.generation)), /electron-fixture-bundle-unbound/u);
  refused(run(elsewhere, electronFixtureOptions(workspace, root)), /electron-fixture-bundle-unbound/u);
  const other = join(root, "Relay-production");
  mkdirSync(other);
  refused(run(probe, electronFixtureOptions(other, checkout.generation)), /electron-fixture-workspace-refused/u);
  refused(run(probe, electronFixtureOptions(join(root, "missing", "Relay-staging"), checkout.generation)), /ENOENT/u);
});

it("restores the sidecar preload before importing the copied shell", () => {
  const launcher = join(root, "fixture-main.mjs");
  writeFileSync(launcher, readFileSync(checkout.launchEntry));
  writeFileSync(join(root, "main.ts"), `process.stdout.write(JSON.stringify([process.env.NODE_OPTIONS, process.env.${ELECTRON_FIXTURE_NODE_OPTIONS}]));`);
  const options = electronFixtureOptions(workspace, checkout.generation);
  const env: NodeJS.ProcessEnv = { ...process.env, [ELECTRON_FIXTURE_NODE_OPTIONS]: options };
  delete env.NODE_OPTIONS;
  const result = spawnSync(process.execPath, [launcher], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, JSON.stringify([options, null]));
});
