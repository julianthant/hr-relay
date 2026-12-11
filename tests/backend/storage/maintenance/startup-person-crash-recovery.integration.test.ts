import { createHmac, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { BrowserRootsSchema } from "../../../../src/backend/storage/browser-root-contract.js";
import { createBrowserRoots } from "../../../../src/backend/storage/browser-roots.js";
import { isStartupProfileHeld } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { testAdmittedWorker, testRunLifecycle } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { detachBoundFixtureWorkers } from "../../../support/helpers/synthetic-database-admission.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

const EVIDENCE_SCAN = "SELECT * FROM run_checkpoints ORDER BY run_id,node_id";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Profile = Awaited<ReturnType<typeof createBoundProfileFixture>>;

async function profile(): Promise<Profile & { profileId: string }> {
  const f = await createBoundProfileFixture();
  cleanups.push(() => f.close());
  return Object.assign(f, { profileId: f.admission.profileBinding.profileId });
}

function openWriter(f: Profile, clock = manualClock(new Date("2026-10-15T20:00:00.000Z"))) {
  return AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "startup-recovery-tests" },
    clock, undefined, undefined, undefined, boundProfileCredentials(f.admission));
}

async function start(f: Profile & { profileId: string }, at: string, refuseRecovery = false) {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const opens = vi.spyOn(AuthorityDatabase.stopped, "openStoppedStartupRecovery");
  const probes = vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  if (refuseRecovery) opens.mockImplementation(() => { throw new Error("fixture refuses the recovery open"); });
  try {
    await initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, manualClock(new Date(at)));
    return { evidenceScan: prepare.mock.calls.some(([sql]) => sql === EVIDENCE_SCAN), recoveryOpens: opens.mock.calls.length,
      probes: probes.mock.calls.length, held: isStartupProfileHeld(lifetime, f.profileId) };
  } finally { prepare.mockRestore(); opens.mockRestore(); probes.mockRestore(); await lifetime.close(); }
}

const AT = "2026-10-15T20:00:00.000Z";
const FULL = { evidenceScan: true, recoveryOpens: 1, probes: 1, held: false };
const REUSED = { evidenceScan: false, recoveryOpens: 0, probes: 0, held: false };

it("runs every startup proof on first use and reuses them only for the identical image", async () => {
  const f = await profile();
  await f.closeController();
  expect(await start(f, AT)).toEqual(FULL);
  expect(await start(f, AT)).toEqual(REUSED);
  const raw = new DatabaseSync(f.path);
  try { raw.exec("CREATE TABLE transient_receipt_fixture(id); DROP TABLE transient_receipt_fixture"); }
  finally { raw.close(); }
  expect(await start(f, AT)).toEqual(FULL);
});

it("skips recovery for a same-day queued run and still probes and opens recovery once that run is stale", async () => {
  const f = await profile();
  const run = runRecordOf({ seed: 1, workflow: "person-lookup" });
  const writer = openWriter(f);
  try {
    writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    writer.authority.runs.enqueue(run);
  } finally { writer.close(); }
  await f.closeController();
  const sameDay = run.envelope.enqueuedAt;
  expect(await start(f, sameDay)).toEqual(FULL);
  expect(await start(f, sameDay)).toEqual(REUSED);
  const laterDay = new Date(Date.parse(sameDay) + 2 * 86_400_000).toISOString();
  expect(await start(f, laterDay)).toEqual({ evidenceScan: false, recoveryOpens: 1, probes: 1, held: false });
});

type Writer = ReturnType<typeof openWriter>;

function activeRun(writer: Writer, workerId: string, state: "claimed" | "validating" | "running"): string {
  writer.authority.runs.enqueue(runRecordOf({ seed: 1, workflow: "person-lookup" }));
  const claimed = writer.authority.runs.claimNext({ workflow: "person-lookup", workerId, now: AT });
  if (claimed.state !== "claimed" || claimed.run.lifecycle.state !== "claimed") throw new Error("fixture run was not claimed");
  const { runId } = claimed.run.envelope, claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const held = { workerId, claimedAt: claimed.run.lifecycle.claimedAt, heartbeatAt: claimed.run.lifecycle.heartbeatAt };
  const lifecycle = testRunLifecycle(writer, manualClock(new Date(AT)));
  if (state !== "claimed") requireLifecycleApplied(lifecycle.workerTransition({ commandId: randomUUID(), runId, claim, lifecycle: { state: "validating", ...held } }));
  if (state === "running") requireLifecycleApplied(lifecycle.workerTransition({ commandId: randomUUID(), runId, claim,
    lifecycle: { state: "running", ...held, currentNodeId: "crm-dates" } }));
  return writer.authority.runs.get(runId)?.lifecycle.state === state ? "claimed" : "unexpected";
}

type Blocker = (writer: Writer, workerId: string) => string | false;
const BLOCKERS: Readonly<Record<string, Blocker>> = {
  "claimed run": (writer, workerId) => activeRun(writer, workerId, "claimed"),
  "validating run": (writer, workerId) => activeRun(writer, workerId, "validating"),
  "running run": (writer, workerId) => activeRun(writer, workerId, "running"),
  "held auth lease": (writer, workerId) =>
    writer.authority.duoCeremonyLeases.acquire({ credentialKey: "a".repeat(64), workerId, system: "crm", now: AT, ttlMs: 60_000 }).state,
  "unreleased exclusive session lease under a running run": (writer, workerId) => activeRun(writer, workerId, "running") === "claimed"
    && writer.authority.exclusiveSessionLeases.acquire({ identityKey: "b".repeat(64), workerId, sessionId: randomUUID(), now: AT }).state,
};

it.each(Object.keys(BLOCKERS))("runs the full crash recovery when the receipt-proved image holds a %s", async blocker => {
  const f = await profile();
  const clock = manualClock(new Date(AT));
  const writer = openWriter(f, clock);
  try {
    const { workerId } = testAdmittedWorker(writer, clock, { path: f.path, workflow: "person-lookup", poolIndex: 1, browserSystems: ["crm"] });
    expect(BLOCKERS[blocker]?.(writer, workerId)).toMatch(/^(claimed|acquired)$/u);
  } finally { detachBoundFixtureWorkers(writer); writer.close(); }
  await f.closeController();
  expect(await start(f, AT, true)).toMatchObject({ evidenceScan: true, recoveryOpens: 1 });
  expect(await start(f, AT)).toMatchObject({ evidenceScan: false, recoveryOpens: 1, probes: 1 });
});

it("still probes and opens recovery when a browser root is not recorded closed", async () => {
  const f = await profile();
  const clock = manualClock(new Date(AT));
  const writer = openWriter(f, clock);
  try {
    const worker = testAdmittedWorker(writer, clock, { path: f.path, workflow: "person-lookup", poolIndex: 1, browserSystems: ["crm"] });
    const profileRoot = join(f.stateRoot, "browsers");
    const launch = createBrowserRoots(f.admission).beginLaunch({ profileId: f.profileId, profileRoot,
      profileDirectory: join(profileRoot, "w1", "crm"), credentialFingerprint: "a".repeat(64),
      owner: { kind: "worker", database: writer, workerId: worker.workerId } });
    launch.closing(); launch.closed();
  } finally { writer.close(); }
  const registry = join(f.machine.stateRoot, "machine", "browser-roots.json");
  await f.closeController();
  expect(await start(f, AT)).toEqual(FULL);
  expect(await start(f, AT)).toEqual(REUSED);
  const document = BrowserRootsSchema.parse(JSON.parse(readFileSync(registry, "utf8")));
  writeFileSync(registry, JSON.stringify({ ...document, roots: document.roots.map(row => ({ ...row, launch: { ...row.launch, state: "open" } })) }), { mode: 0o600 });
  expect(await start(f, AT)).toMatchObject({ evidenceScan: false, recoveryOpens: 1, probes: 1 });
});

const SealedSchema = z.strictObject({ receipt: z.object({ evidencePlan: z.strictObject({ descriptors: z.string(), inputs: z.string() }).optional() }).passthrough(), mac: z.string() });

it.each(["foreign-descriptors", "bad-seal", "claim-removed"] as const)("runs the full evidence-schema inspection when the plan claim is not the sealed one (%s)", async scenario => {
  const f = await profile();
  const receipt = join(f.stateRoot, ".startup-inspection.json"), pepper = join(f.machine.stateRoot, "machine", "profile-pepper");
  await f.closeController();
  expect(await start(f, AT)).toEqual(FULL);
  const disk = SealedSchema.parse(JSON.parse(readFileSync(receipt, "utf8")));
  expect(disk.receipt.evidencePlan).toBeDefined();
  if (scenario === "claim-removed") delete disk.receipt.evidencePlan;
  else if (disk.receipt.evidencePlan !== undefined) disk.receipt.evidencePlan.descriptors = "f".repeat(64);
  const mac = scenario === "bad-seal" ? disk.mac : createHmac("sha256", readFileSync(pepper))
    .update("relay:registered-person-startup-receipt\0").update(canonicalJsonStringify(disk.receipt)).digest("hex");
  writeFileSync(receipt, JSON.stringify({ receipt: disk.receipt, mac }), { mode: 0o600 });
  expect(await start(f, AT)).toMatchObject({ evidenceScan: true, held: false });
});
