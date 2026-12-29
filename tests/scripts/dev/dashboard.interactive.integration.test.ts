import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { runDevDashboard } from "../../../scripts/dev/dashboard.js";
import { previewPerson } from "../../../scripts/seeds/interactive-people.js";
import { journeyRequests } from "../../support/helpers/dashboard/journey-requests.js";
import type { JourneyCleanups } from "../../support/helpers/dashboard/run-journey-world.js";
import { scaledMs } from "../../support/time-scale.js";
import { rehearsalEnvironment, rehearsalFolder, seedRehearsal, startRehearsal } from "./interactive-rehearsal.js";

const SLOW_LOOKUP = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true,
  emplId: previewPerson({ name: "Synthetic Dana" }).emplId };
const STOP_LIMIT_MS = 20_000;
const ORPHAN_LIMIT_MS = 30_000;
const cleanups: JourneyCleanups = [];
afterEach(async () => { for (const step of cleanups.splice(0).reverse()) await step(); }, 60_000);

function pidAlive(pid: number): boolean {
  try { return process.kill(pid, 0); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function holdLookup(expectedExit: 0 | 1) {
  const relay = await startRehearsal(cleanups, expectedExit);
  const runId = await journeyRequests(relay.origin).start("person-lookup", SLOW_LOOKUP);
  const { backend, worker } = await vi.waitFor(() => {
    const { admittedBy, searchedBy } = relay.stored.runProcesses(runId);
    assert.ok(admittedBy !== undefined && searchedBy !== undefined, relay.output());
    return { backend: admittedBy, worker: searchedBy };
  }, { timeout: scaledMs(60_000), interval: 50 });
  assert.equal(new Set([process.pid, relay.launcher.pid, backend, worker]).size, 4, "the launcher, backend and worker are separate processes");
  assert.deepEqual([backend, worker].map(pidAlive), [true, true]);
  assert.deepEqual(relay.started(), [{ runId, state: "running", outcome: null }]);
  return { relay, runId, backend, worker };
}

const launcherExit = ({ launcher, output }: Awaited<ReturnType<typeof startRehearsal>>) => vi.waitFor(() => {
  assert.notEqual(launcher.exitCode ?? launcher.signalCode, null, output());
  return { code: launcher.exitCode, signal: launcher.signalCode };
}, { timeout: scaledMs(STOP_LIMIT_MS), interval: 25 });

it("serves an interactive rehearsal that names itself, refuses outside work and closes cleanly", async () => {
  const temporary = rehearsalFolder();
  try {
    const { launch, origin } = await seedRehearsal(temporary);
    const signals = new EventEmitter(), errors: string[] = [];
    const done = runDevDashboard({ seeded: launch, interactive: true, signals,
      writeError: error => { errors.push(error); } });
    try {
      const environment = await Promise.race([
        done.then(code => { throw new Error(`interactive exited ${String(code)}: ${errors.join("")}`); }),
        vi.waitFor(() => rehearsalEnvironment(origin), { timeout: 18_000 }),
      ]);
      expect(environment).toEqual({ kind: "installed", profile: "development", scenario: "everyday", interactive: true });
      const state = await (await fetch(`${origin}/api/v1/profile/state`)).json() as unknown;
      expect(state).toMatchObject({ state: "active" });
      for (const path of ["/api/v1/settings/path-picker", "/api/v1/settings/chatgpt-account/sign-in", "/api/v1/profile/delete-account"]) {
        const reply = await fetch(origin + path, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
        assert.equal(reply.status, 403);
        expect(await reply.json()).toMatchObject({ code: "SAMPLE_RUN_REFUSED" });
      }
    } finally { signals.emit("SIGTERM"); }
    assert.equal(await done, 0, errors.join(""));
    assert.equal(existsSync(`${launch.storeDirectory}.seeded-running`), false);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}, 60_000);

it("stops cleanly while a lookup is held, with its worker gone before the launcher exits", async () => {
  const { relay, runId, backend, worker } = await holdLookup(0);
  assert.equal(relay.launcher.send("stop"), true);
  assert.deepEqual(await launcherExit(relay), { code: 0, signal: null }, relay.output());
  assert.deepEqual([backend, worker].map(pidAlive), [false, false]);
  assert.deepEqual(relay.stored.failures().filter(failure => failure.runId === runId), [], relay.output());
  assert.deepEqual(relay.started(), [{ runId, state: "queued", outcome: null }]);
  relay.assertNoNewWrites();
}, 180_000);

it("ends the worker holding a lookup soon after its backend is lost", async () => {
  const { relay, runId, backend, worker } = await holdLookup(1);
  assert.equal(process.kill(backend, "SIGKILL"), true);
  await vi.waitFor(() => { assert.equal(pidAlive(worker), false, relay.output()); }, { timeout: ORPHAN_LIMIT_MS, interval: 25 });
  assert.deepEqual(await launcherExit(relay), { code: 1, signal: null }, relay.output());
  assert.deepEqual(relay.started().map(run => [run.runId, run.outcome]), [[runId, null]]);
  relay.assertNoNewWrites();
}, 180_000);
