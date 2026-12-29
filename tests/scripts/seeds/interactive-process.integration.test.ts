import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "vitest";
import { SEEDED_FOLDER_MARKERS } from "../../../src/backend/app/config/launch-workspace.js";
import { workerBootstrapEnvironment } from "../../../src/models/config/secrets.js";
import { captureNode } from "../../support/helpers/owned-child.js";

const guarded = new URL("../../../scripts/seeds/interactive-preload.ts", import.meta.url).href;
const DASHBOARD = ["scripts/seeds/interactive-dashboard.ts"];
const WORKER = ["scripts/seeds/interactive-worker.ts", "1", "worker", "person-lookup"];
let temporary: string, store: string;

beforeEach(() => {
  temporary = mkdtempSync(join(realpathSync(tmpdir()), "relay-interactive-"));
  store = join(temporary, "store");
  mkdirSync(store, { mode: 0o700 });
});
afterEach(() => { rmSync(temporary, { recursive: true, force: true }); });

const markStore = (scenario: string): void => { writeFileSync(join(store, SEEDED_FOLDER_MARKERS.store), `${scenario}\n`, { mode: 0o600 }); };

function start(entry: readonly string[], home: string, preload = guarded) {
  const launch = JSON.stringify({ backendPort: 41001, lockPort: 41002, frontendPort: 41003, storeDirectory: store });
  return captureNode(["--conditions=development", "--import", preload, ...entry], { timeoutMs: 25_000, env: {
    ...workerBootstrapEnvironment(), RELAY_RUNTIME_PROFILE: "development", RELAY_SEEDED_LAUNCH: launch, HOME: home, USERPROFILE: home } });
}

function assertUntouched(): void {
  assert.deepEqual(readdirSync(store), [SEEDED_FOLDER_MARKERS.store]);
  assert.equal(existsSync(`${store}.home`), false);
}

it.each([["dashboard", DASHBOARD], ["worker", WORKER]] as const)("refuses the %s without its isolation before it opens the store", async (_title, entry) => {
  markStore("everyday");
  await assert.rejects(start(entry, `${store}.home`, "tsx"), { stderr: /interactive-rehearsal-preload-refused/u });
  assertUntouched();
});

it.each([
  ["dashboard", "the operator's home", DASHBOARD, () => "/rehearsal/operator"],
  ["worker", "the operator's home", WORKER, () => "/rehearsal/operator"],
  ["dashboard", "a home outside temporary storage", DASHBOARD, () => "/rehearsal/store.home"],
  ["worker", "a home outside temporary storage", WORKER, () => "/rehearsal/store.home"],
  ["dashboard", "another store's home", DASHBOARD, () => `${join(temporary, "other")}.home`],
] satisfies [string, string, readonly string[], () => string][])("refuses the %s with %s in place of its own", async (_title, _what, entry, home) => {
  markStore("everyday");
  await assert.rejects(start(entry, home()), { stderr: /interactive-rehearsal-home-refused/u });
  assertUntouched();
});

it("refuses a worker whose home names no store before it asks for the parent's lock", async () => {
  await assert.rejects(start(WORKER, `${join(temporary, "other")}.home`), { stderr: /requires an isolated temporary directory/u });
});

it("lets an isolated worker reach the parent's lock", async () => {
  markStore("everyday");
  await assert.rejects(start(WORKER, `${store}.home`), { stderr: /runtime-parent-channel-required/u });
  assertUntouched();
});

it.each([
  ["another workflow", ["1", "worker", "separations"]],
  ["another command", ["1", "storage", "person-lookup"]],
])("refuses a worker started for %s before it reads a store", async (_title, args) => {
  await assert.rejects(start(["scripts/seeds/interactive-worker.ts", ...args], `${store}.home`), { stderr: /interactive-rehearsal-workflow-refused/u });
});

it.each([["dashboard", DASHBOARD], ["worker", WORKER]] as const)("refuses the %s for another scenario", async (_title, entry) => {
  markStore("needs-you");
  await assert.rejects(start(entry, `${store}.home`), { stderr: /interactive-rehearsal-scenario-refused/u });
  assertUntouched();
});

it("refuses a dashboard whose folder carries no seeded store marker", async () => {
  await assert.rejects(start(DASHBOARD, `${store}.home`), { stderr: /\.relay-seeded-store/u });
});
