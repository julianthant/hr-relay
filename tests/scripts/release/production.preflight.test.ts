import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { remote } from "../../../scripts/release/github.js";
import { beginShutdownQuit } from "../../../scripts/release/production-backup.js";
import { productionListener } from "../../../scripts/release/production-launch.js";
import { acquireProductionLauncherLock, captureQuitProcesses } from "../../../scripts/release/production-processes.js";
import { quitIdleDashboard } from "../../../scripts/release/production-session.js";
import { productionRelease } from "../../../scripts/release/production.js";
import { runRelease } from "../../../scripts/release/release.js";
import { cleanCheckoutTree, gitInCheckout } from "../../../scripts/release/tooling-tree.js";
import { applicationDataWorkspace } from "../../../src/backend/app/config/runtime-isolation.js";
import { RuntimeAdmission } from "../../../src/backend/storage/admission/admission.js";
import { acquireRuntimeLifetimeLock, RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import * as processClosure from "../../../src/backend/storage/maintenance/process-closure.js";
import { withReadonlyAuthoritySnapshot } from "../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { StoppedRegistryV5Schema } from "../../../src/backend/storage/stopped-login-formats.js";
import { ProfileOperationSchema, ProfileRegistryDocumentSchema } from "../../../src/models/profiles/profile.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import {
  pristineReleaseWorkspace, stoppedReleaseWorkspace, syntheticReleaseShutdownBackup, unfinishedReleaseLogout,
} from "../../support/fixtures/release/stopped-control.js";

vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: vi.fn() }));
vi.mock("../../../scripts/release/production-launch.js", () => ({ productionListener: vi.fn(), releaseLaunch: vi.fn() }));
vi.mock("../../../scripts/release/production-processes.js", () => ({
  acquireProductionLauncherLock: vi.fn(), captureQuitProcesses: vi.fn(),
}));
vi.mock("../../../scripts/release/production-session.js", () => ({ productionOrigin: "http://127.0.0.1:3938", quitIdleDashboard: vi.fn() }));
vi.mock("../../../scripts/release/tooling-tree.js", () => ({ gitInCheckout: vi.fn(), cleanCheckoutTree: vi.fn() }));
vi.mock("../../../src/backend/app/config/runtime-isolation.js", async original => ({
  ...await original<typeof import("../../../src/backend/app/config/runtime-isolation.js")>(), applicationDataWorkspace: vi.fn(), runtimeProfile: "production",
}));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", async original => ({
  ...await original<typeof import("../../../src/backend/storage/admission/lifetime-lock.js")>(), acquireRuntimeLifetimeLock: vi.fn(),
}));
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function releaseHarness(workspace: string, lifetime: RuntimeLifetimeLock) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-release-preflight-"));
  const checkout = join(home, "Projects", "hr-relay-production");
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(checkout, { recursive: true });
  for (const key of Object.keys(process.env).filter(key => key.startsWith("GIT_"))) vi.stubEnv(key, undefined);
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  vi.mocked(applicationDataWorkspace).mockReturnValue(workspace);
  vi.mocked(homedir).mockReturnValue(home);
  vi.mocked(gitInCheckout).mockImplementation((_root, args) => args[0] === "remote" ? remote : checkout);
  vi.mocked(cleanCheckoutTree).mockReturnValue("a".repeat(40));
  vi.mocked(acquireRuntimeLifetimeLock).mockResolvedValueOnce(lifetime).mockImplementation(() => RuntimeLifetimeLock.acquire(0));
  const launcher = { server: new Server(), isHeld: vi.fn(() => true), close: vi.fn(async () => {}) };
  vi.mocked(acquireProductionLauncherLock).mockResolvedValue(launcher);
  const publish = vi.fn(), syncStaging = vi.fn(), deployAndRestartDashboard = vi.fn<() => Promise<void>>(),
    descriptors = vi.fn(() => "p123\nfcwd\ntDIR\nn/synthetic-other\n");
  vi.spyOn(processClosure.profileProcessQuery, "spawnSync").mockImplementation(command => ({ pid: 0, output: [], stderr: "", status: 0, signal: null,
    stdout: command === "/bin/ps" ? " 123 synthetic-worker\n" : descriptors() }));
  const run = async () => {
    const release = productionRelease(vi.fn());
    try {
      await runRelease(false, { printPlan: vi.fn(), verifyPromotion: vi.fn(),
        stopIdleDashboard: release.stopIdleDashboard, publish, syncStaging, deployAndRestartDashboard });
    } finally { await release.close(); }
  };
  return { run, publish, syncStaging, deployAndRestartDashboard, launcher, descriptors };
}

function verifiedQuit(fixture: Awaited<ReturnType<typeof stoppedReleaseWorkspace>>) {
  const listener = { pid: "1234", generation: "a".repeat(64) };
  vi.mocked(productionListener).mockReturnValue(listener);
  vi.mocked(captureQuitProcesses).mockReturnValue({ exited: () => true, assertCurrent: vi.fn() });
  const verified = vi.fn();
  vi.mocked(quitIdleDashboard).mockImplementationOnce(async assertCurrent => {
    assertCurrent();
    const requestedAt = systemClock.now().toISOString();
    const hold = beginShutdownQuit({ profileId: fixture.profileId, epoch: 1, runtimeGeneration: 1,
      requestedAt, commandId: randomUUID() });
    syntheticReleaseShutdownBackup(fixture, requestedAt);
    vi.mocked(productionListener).mockReturnValue(undefined);
    return async assertStopped => {
      await hold.complete(assertStopped);
      verified();
    };
  });
  return verified;
}

it.each(["already stopped", "verified quit", "current format"])("publishes %s with custody and preserves the conversion source", async scenario => {
  const current = scenario === "current format";
  const fixture = await stoppedReleaseWorkspace(current ? "current" : "predecessor");
  const { run, publish, syncStaging, deployAndRestartDashboard, launcher, descriptors } = releaseHarness(fixture.workspace, fixture.lifetime);
  const verified = scenario === "verified quit" ? verifiedQuit(fixture) : undefined;
  const before = fixture.snapshot();
  publish.mockImplementation(() => {
    fixture.lifetime.assertHeld();
    expect(launcher.isHeld).toHaveReturnedWith(true);
    expect(launcher.close).not.toHaveBeenCalled();
    if (verified) expect(verified).toHaveBeenCalledOnce();
    expect(descriptors).toHaveBeenCalledTimes(1);
    expect(fixture.snapshot()).toEqual(before);
  });
  if (!current) deployAndRestartDashboard.mockImplementation(async () => {
    vi.unstubAllGlobals();
    const census = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
    try {
      const admission = await RuntimeAdmission.issue.convertStoppedMachineControl(fixture.workspace, fixture.lifetime, { convertPredecessor: true });
      admission.release();
      expect(census).toHaveBeenCalled();
      expect(readFileSync(fixture.marker, "utf8")).toMatch(/"schemaVersion":11/u);
    } finally { census.mockRestore(); }
  });
  await run();
  expect(publish).toHaveBeenCalledOnce();
  expect(syncStaging).toHaveBeenCalledOnce();
  expect(deployAndRestartDashboard).toHaveBeenCalledOnce();
});
it.each(["missing witness", "wrong witness", "unproved inactive member", "interrupted control", "missing marker", "wrong continuity"])(
  "refuses publication and stopped retry with %s", async fault => {
    const fixture = await stoppedReleaseWorkspace("predecessor");
    const { run, publish, syncStaging, deployAndRestartDashboard } = releaseHarness(fixture.workspace, fixture.lifetime);
    const verified = fault === "unproved inactive member" ? verifiedQuit(fixture) : undefined;
    switch (fault) {
      case "missing witness": unlinkSync(fixture.witness);
        break;
      case "wrong witness": {
        const prior = readFileSync(fixture.witness, "utf8");
        const wrong = prior.replace(/"mac":"[0-9a-f]{64}"/u, `"mac":"${"0".repeat(64)}"`);
        expect(wrong).not.toBe(prior);
        writeFileSync(fixture.witness, wrong);
        break;
      }
      case "unproved inactive member": fixture.addUnprovedMember();
        break;
      case "interrupted control": writeFileSync(join(fixture.control, ".login-removal.stage"), "incomplete", { mode: 0o600 });
        break;
      case "missing marker": unlinkSync(fixture.marker);
        break;
      case "wrong continuity": writeFileSync(join(fixture.control, "profile-registry.json"), "{}");
        break;
    }
    const before = fixture.snapshot();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(run()).rejects.toMatchObject({ name: "ProductionStoragePreflightError" });
      expect(fixture.snapshot()).toEqual(before);
    }
    if (verified) expect(verified).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    expect(syncStaging).not.toHaveBeenCalled();
    expect(deployAndRestartDashboard).not.toHaveBeenCalled();
  },
);

type Fixture = Awaited<ReturnType<typeof stoppedReleaseWorkspace>>;
const Continuity = z.looseObject({ digest: z.string(), operations: z.array(z.strictObject({ operationId: z.uuid(), digest: z.string() })) });
const RegistryJson = z.looseObject({ profiles: z.array(z.looseObject({ profileId: z.string(), registration: z.looseObject({}) })) });
type Member = z.infer<typeof RegistryJson>["profiles"][number];
const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
const copy = (member: Member) => ({ ...member, profileId: randomUUID(),
  registration: { ...member.registration, operationId: randomUUID(), commandId: randomUUID(), writeId: randomUUID() } });

function rewriteContinuity(fixture: Fixture, change: (continuity: z.infer<typeof Continuity>) => object) {
  const witness = join(fixture.control, "profile-registry.json");
  writeFileSync(witness, JSON.stringify(change(Continuity.parse(JSON.parse(readFileSync(witness, "utf8"))))));
}

function rewriteRegistry(fixture: Fixture, predecessor: boolean, rows: (member: Member) => unknown[]) {
  const path = join(fixture.machine, "profiles.json");
  const prior = RegistryJson.parse(JSON.parse(readFileSync(path, "utf8")));
  const [member] = prior.profiles;
  if (member === undefined) throw new Error("Missing synthetic member.");
  const document = (predecessor ? StoppedRegistryV5Schema : ProfileRegistryDocumentSchema).parse({ ...prior, profiles: rows(member) });
  writeFileSync(path, JSON.stringify(document));
  rewriteContinuity(fixture, continuity => ({ ...continuity, digest: digest(document) }));
}

function addUnfinishedOperation(fixture: Fixture) {
  const operationId = randomUUID();
  writeOperation(fixture, ProfileOperationSchema.parse({ schemaVersion: 2, kind: "sign-up", operationId, profileId: randomUUID(),
    commandId: randomUUID(), writeId: randomUUID(), workspace: true, createdAt: systemClock.now().toISOString(), commandFingerprint: "a".repeat(64),
    credentials: { operationId, keyId: randomUUID(), generation: 1, phase: "planned" }, phase: "applying" }));
}

function writeOperation(fixture: Fixture, operation: z.infer<typeof ProfileOperationSchema>) {
  const { operationId } = operation, directory = join(fixture.machine, "operations"), path = join(directory, `${operationId}.json`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(operation), { flag: "wx", mode: 0o600 });
  rewriteContinuity(fixture, continuity => ({ ...continuity, operations: [...continuity.operations, { operationId, digest: digest(operation) }]
    .sort((left, right) => left.operationId.localeCompare(right.operationId)) }));
  return path;
}

function writeVerifier(fixture: Fixture, profileId: string) {
  writeFileSync(join(fixture.machine, "profile-verifiers.json"), JSON.stringify({ schemaVersion: 1, profiles: [{
    profileId, emailKey: "c".repeat(64), salt: "a".repeat(32), passwordVerifier: "b".repeat(64), consecutiveFailures: 0 }] }));
}

type PreflightCause = RegExp | Readonly<{ name: "ZodError"; issues: readonly unknown[] }>;

async function expectPreflightError(run: () => Promise<void>, cause: PreflightCause) {
  const failure: unknown = await run().then(() => undefined, (error: unknown) => error);
  expect(failure).toMatchObject({ name: "ProductionStoragePreflightError" });
  const evidence = failure instanceof Error && failure.cause instanceof Error ? failure.cause : undefined;
  if (cause instanceof RegExp) expect(evidence?.message).toMatch(cause);
  else expect(evidence).toMatchObject(cause);
}
async function expectNamedRefusal(fixture: Fixture, harness: ReturnType<typeof releaseHarness>, cause: PreflightCause, extraPaths: readonly string[] = []) {
  const before = fixture.snapshot(extraPaths);
  const entries = () => readdirSync(fixture.workspace, { recursive: true }).sort(), beforeEntries = entries();
  for (let attempt = 0; attempt < 2; attempt++) {
    await expectPreflightError(harness.run, cause);
    expect(fixture.snapshot(extraPaths)).toEqual(before);
    expect(entries()).toEqual(beforeEntries);
  }
  expect(harness.publish).not.toHaveBeenCalled();
  expect(harness.syncStaging).not.toHaveBeenCalled();
  expect(harness.deployAndRestartDashboard).not.toHaveBeenCalled();
}
it.each(["current", "predecessor"] as const)("refuses %s release for a schema-valid continuity mismatch", async format => {
  const fixture = await stoppedReleaseWorkspace(format);
  const harness = releaseHarness(fixture.workspace, fixture.lifetime);
  rewriteContinuity(fixture, continuity => ({ ...continuity, digest: continuity.digest === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64) }));
  await expectNamedRefusal(fixture, harness, /profile-registry-continuity-mismatch/u);
});
async function expectDatabaseHeldRefusal(format: "current" | "predecessor") {
  const fixture = await stoppedReleaseWorkspace(format);
  const harness = releaseHarness(fixture.workspace, fixture.lifetime), held = `p124\nf7\ntREG\nn${fixture.database}\n`;
  harness.descriptors.mockReturnValue(held).mockImplementationOnce(() => {
    fixture.lifetime.assertHeld();
    expect(harness.launcher.close).not.toHaveBeenCalled();
    return held;
  });
  await expectNamedRefusal(fixture, harness, /^profile-process-closure-unproved$/u);
}
it("holds marker 10 release before publication while an unrelated process holds its database", () => expectDatabaseHeldRefusal("predecessor"));
it("holds marker 11 release before publication while an unrelated process holds its database", () => expectDatabaseHeldRefusal("current"));
const privateWrite = { mode: 0o600 } as const;

function retainBrowserStage(fixture: Fixture, suffix: "tmp" | "compact.tmp"): string[] {
  const stage = join(fixture.machine, `.browser-roots.${randomUUID()}.${suffix}`);
  writeFileSync(stage, readFileSync(fixture.browserRegistryPath), privateWrite);
  return [stage];
}
it("holds marker 10 release for an unfinished logout with matching continuity", async () => {
  const fixture = await stoppedReleaseWorkspace("predecessor");
  const operation = writeOperation(fixture, unfinishedReleaseLogout(fixture));
  await expectNamedRefusal(fixture, releaseHarness(fixture.workspace, fixture.lifetime),
    /^Person Lookup workspace has an unfinished profile operation\.$/u, [operation]);
});
it("holds marker 10 release for an unrecognized retained control archive entry", async () => {
  const fixture = await stoppedReleaseWorkspace("predecessor");
  const archive = join(fixture.control, "profile-control-upgrades");
  mkdirSync(archive, { mode: 0o700 });
  const entry = join(archive, "other.json");
  writeFileSync(entry, "{}", privateWrite);
  await expectNamedRefusal(fixture, releaseHarness(fixture.workspace, fixture.lifetime),
    /^runtime-control: profile-control-upgrade-archive-unrecognized: "other\.json"$/u, [entry]);
});
const browserFaults = [
  ["missing browser registry", (f: Fixture) => {
    unlinkSync(f.browserRegistryPath);
    return [];
  },
    /^runtime-control: profile-registry-evidence-missing$/u],
  ["malformed browser registry", (f: Fixture) => {
    writeFileSync(f.browserRegistryPath, JSON.stringify({ ...f.browserRegistry, unexpected: true }));
    return [];
  }, { name: "ZodError", issues: [{ code: "unrecognized_keys", keys: ["unexpected"], path: [] }] }],
  ["foreign browser registry", (f: Fixture) => {
    writeFileSync(f.browserRegistryPath, JSON.stringify({ ...f.browserRegistry, installationId: randomUUID() }));
    return [];
  }, /^runtime-control: browser-registry-installation-mismatch$/u],
  ["retained browser registry stage", (f: Fixture) => retainBrowserStage(f, "tmp"),
    /^runtime-control: release-profile-control-interrupted$/u],
  ["retained compact browser registry stage", (f: Fixture) => retainBrowserStage(f, "compact.tmp"),
    /^runtime-control: release-profile-control-interrupted$/u],
] as const;

it.each((["current", "predecessor"] as const).flatMap(format =>
  browserFaults.map(([fault, change, cause]) => [format, fault, change, cause] as const),
))("holds %s release for %s", async (format, _fault, change, cause) => {
  const fixture = await stoppedReleaseWorkspace(format);
  const extraPaths = change(fixture);
  await expectNamedRefusal(fixture, releaseHarness(fixture.workspace, fixture.lifetime), cause, extraPaths);
});
it.each([
  ["obsolete pepper", "current", (f: Fixture) => writeFileSync(join(f.machine, "profile-pepper"), Buffer.alloc(32), privateWrite), /profile-login-upgrade-obsolete-files/u],
  ["obsolete verifier", "current", (f: Fixture) => writeFileSync(join(f.machine, "profile-verifiers.json"), "{}", privateWrite), /profile-login-upgrade-obsolete-files/u],
  ["short seal key", "current", (f: Fixture) => writeFileSync(join(f.machine, "authority-seal-key"), Buffer.alloc(31)), /profile-authority-seal-key-invalid/u],
  ["damaged registry", "current", (f: Fixture) => writeFileSync(join(f.machine, "profiles.json"), "{}"), /\S/u],
  ["erase intent", "current", (f: Fixture) => writeFileSync(join(f.control, "account-deletion.json"), "{}", privateWrite), /release-profile-control-interrupted/u],
  ["stale mutation lock", "current", (f: Fixture) => writeFileSync(join(f.control, ".installation-mutation.lock"), "", privateWrite), /release-profile-control-interrupted/u],
  ["fixed-layout intent", "current", (f: Fixture) => writeFileSync(join(f.workspace, ".tracker", "fixed-layout.json"), "{}", privateWrite), /\S/u],
  ["second workspace row", "current", (f: Fixture) => rewriteRegistry(f, false, member => [member, copy(member)]), /ownership is ambiguous/u],
  ["unsaved owner", "current", (f: Fixture) => rewriteRegistry(f, false, member => [{ ...member, credentialState: "wiped" }]), /owner is unavailable/u],
  ["unfinished operation", "current", addUnfinishedOperation, /unfinished profile operation/u],
  ["verifier for the workspace", "predecessor", (f: Fixture) => writeVerifier(f, f.profileId), /profile-control-upgrade-verifier-membership/u],
  ["verifier for an unknown person", "predecessor", (f: Fixture) => writeVerifier(f, randomUUID()), /profile-control-upgrade-verifier-membership/u],
  ["second ready member", "predecessor", (f: Fixture) => rewriteRegistry(f, true, member => [member, copy(member)]), /profile-multiple-people/u],
  ["stale store lock", "predecessor", (f: Fixture) => writeFileSync(join(f.control, `stopped-store-${f.profileId}.lock`), "", privateWrite),
    /release-stopped-store-witness-interrupted/u],
] as const)("refuses %s in %s storage before publication with its named cause", async (_fault, format, change, cause) => {
  const fixture = await stoppedReleaseWorkspace(format);
  const harness = releaseHarness(fixture.workspace, fixture.lifetime);
  change(fixture);
  await expectNamedRefusal(fixture, harness, cause);
});
it.each(["publication.stage", "account-deletion.tmp"])("refuses interrupted erase residue %s and preserves its bytes", async suffix => {
  const fixture = await stoppedReleaseWorkspace("current");
  const harness = releaseHarness(fixture.workspace, fixture.lifetime);
  const residue = join(fixture.control, `account-deletion.json.${suffix}`), bytes = Buffer.from(randomUUID());
  writeFileSync(residue, bytes, privateWrite);
  await expectNamedRefusal(fixture, harness, /account-deletion-publication-stage-changed/u);
  expect(readFileSync(residue)).toEqual(bytes);
});
function damageAuthorityPage(path: string): void {
  const offset = withReadonlyAuthoritySnapshot(path, database => {
    const pageSize = z.number().int().positive().parse(database.prepare("PRAGMA page_size").get()?.page_size);
    const rootPage = z.number().int().min(2).parse(database.prepare("SELECT rootpage FROM sqlite_schema WHERE name='runs'").get()?.rootpage);
    return (rootPage - 1) * pageSize;
  });
  const bytes = readFileSync(path);
  bytes[offset] = 0xff;
  writeFileSync(path, bytes);
}
it.each(["current", "predecessor"] as const)("holds %s release before publication when stopped authority is unusable", async format => {
  const fixture = await stoppedReleaseWorkspace(format);
  const harness = releaseHarness(fixture.workspace, fixture.lifetime);
  damageAuthorityPage(fixture.database);
  const binding = withReadonlyAuthoritySnapshot(fixture.database, database => database.prepare("SELECT profile_id FROM database_states WHERE id=1").get());
  expect(binding?.profile_id).toBe(fixture.profileId);
  const [, ...setupCompanions] = fixture.snapshotAuthority();
  await expectNamedRefusal(fixture, harness, /malformed|integrity|expected.*ok/isu);
  writeFileSync(fixture.database, "invalid SQLite source");
  await expectNamedRefusal(fixture, harness, /not a database/iu);
  unlinkSync(fixture.database);
  await expectNamedRefusal(fixture, harness, /authority-backup-source-missing/u);
  expect(fixture.snapshotAuthority()).toEqual([undefined, ...setupCompanions]);
});
it.each(["current", "predecessor"] as const)("holds %s release for an otherwise valid foreign authority", async format => {
  const fixture = await stoppedReleaseWorkspace(format);
  const other = await stoppedReleaseWorkspace(format);
  writeFileSync(fixture.database, readFileSync(other.database));
  await expectNamedRefusal(fixture, releaseHarness(fixture.workspace, fixture.lifetime), /release-authority-membership-mismatch/u);
});
it.each(["current", "predecessor"] as const)("holds %s release when the source generation disagrees with its witness", async format => {
  const fixture = await stoppedReleaseWorkspace(format);
  const database = new DatabaseSync(fixture.database);
  try {
    const update = database.prepare(`UPDATE database_states
      SET authority_generation=authority_generation+1, search_generation=NULL, search_state='invalid'
      WHERE id=1`).run();
    expect(update.changes).toBe(1);
  }
  finally { database.close(); }
  await expectNamedRefusal(fixture, releaseHarness(fixture.workspace, fixture.lifetime), /release-authority-witness-mismatch/u);
});
it.each(["witness", "pin", "enrollment", "lock"] as const)("holds marker 11 release for interrupted stopped proof involving %s", async fault => {
  const fixture = await stoppedReleaseWorkspace("current");
  const { control, profileId, witness } = fixture;
  if (fault === "lock") writeFileSync(join(control, `stopped-store-${profileId}.lock`), "", privateWrite);
  else unlinkSync(fault === "witness" ? witness : join(control, `stopped-store-${profileId}.${fault === "pin" ? "pin" : "enrolled"}`));
  await expectNamedRefusal(fixture, releaseHarness(fixture.workspace, fixture.lifetime), /stopped-store-witness-(?:interrupted|missing|enrollment)/u);
});
it("holds release while a machine registry lock remains", async () => {
  const fixture = await stoppedReleaseWorkspace("current");
  const lock = join(fixture.machine, ".profile-registry.lock"), bytes = Buffer.from(randomUUID());
  writeFileSync(lock, bytes, privateWrite);
  await expectNamedRefusal(fixture, releaseHarness(fixture.workspace, fixture.lifetime), /release-profile-control-interrupted/u);
  expect(readFileSync(lock)).toEqual(bytes);
});
it("holds marker 10 release before first stopped-store enrollment", async () => {
  const fixture = await stoppedReleaseWorkspace("predecessor");
  unlinkSync(fixture.witness);
  for (const suffix of ["pin", "enrolled"]) unlinkSync(join(fixture.control, `stopped-store-${fixture.profileId}.${suffix}`));
  await expectNamedRefusal(fixture, releaseHarness(fixture.workspace, fixture.lifetime), /stopped-store-witness-missing/u);
});
it.each(["blank", "pristine"] as const)("holds a %s release workspace without initializing it", async state => {
  const fixture = await pristineReleaseWorkspace();
  if (state === "blank") rmSync(join(fixture.workspace, ".tracker"), { recursive: true });
  const harness = releaseHarness(fixture.workspace, fixture.lifetime);
  const before = readdirSync(fixture.workspace, { recursive: true }).sort();
  const cause = state === "blank" ? /release-installation-control-missing/u : /release-person-lookup-workspace-required/u;
  for (let attempt = 0; attempt < 2; attempt++) {
    await expectPreflightError(harness.run, cause);
    expect(readdirSync(fixture.workspace, { recursive: true }).sort()).toEqual(before);
  }
  expect(harness.publish).not.toHaveBeenCalled();
  expect(harness.syncStaging).not.toHaveBeenCalled();
  expect(harness.deployAndRestartDashboard).not.toHaveBeenCalled();
});
