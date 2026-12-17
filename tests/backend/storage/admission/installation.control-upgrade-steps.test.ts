import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { z } from "zod";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireStoppedProfileControlUpgrade, controlUpgradeStep, type ControlUpgradeEvent, type ControlUpgradePhase } from "../../../../src/backend/storage/admission/installation.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { publishStoppedCanonicalCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { upgradeStoppedMachineControl } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { composeStoppedControlCredentialInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { createNativeBrowserProbe } from "../../../../src/backend/runtime/browser/native-browser.js";
import type { BrowserProfileProbeFactory } from "../../../../src/backend/storage/browser-roots.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { FakeKeyringEntry } from "../../../support/helpers/credential-keychain-fake.js";
import { createHistoricalIncompleteProfileFixture } from "../../../support/fixtures/storage/historical-incomplete-profile-fixture.js";
import { writeStoppedProfileControlPredecessor } from "../../../support/fixtures/storage/stopped-profile-control-predecessor.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

describe("control-upgrade step table", () => {
  it.each([
    ["preparing", "plan-browsers", "run"], ["preparing", "stage-browsers", "run"], ["preparing", "publish", "refused"],
    ["preparing", "publish-credentials", "refused"], ["preparing", "finish", "refused"],
    ["backing-up", "plan-browsers", "passed"], ["backing-up", "stage-browsers", "passed"], ["backing-up", "publish", "run"],
    ["backing-up", "publish-credentials", "refused"], ["backing-up", "finish", "refused"],
    ["publishing", "plan-browsers", "passed"], ["publishing", "stage-browsers", "passed"], ["publishing", "publish", "run"],
    ["publishing", "publish-credentials", "run"], ["publishing", "finish", "run"],
  ] as const satisfies readonly (readonly [ControlUpgradePhase, ControlUpgradeEvent, "run" | "passed" | "refused"])[])("%s + %s is %s", (phase, event, step) => {
    assert.equal(controlUpgradeStep(phase, event), step);
  });
});

const probe = (input: { signal: AbortSignal }) => ({ signal: input.signal, async probe() { assert.fail("an empty installation must not open Chromium"); } });
const read = (path: string) => z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(path, "utf8")));
const write = (path: string, value: unknown) => writeFileSync(path, canonicalJsonStringify(value), { mode: 0o600 });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const FileSchema = z.looseObject({ digest: z.string() });
const ReceiptSchema = z.looseObject({ operationId: z.uuid(), phase: z.string(), browsers: z.looseObject({}),
  priorRegistry: FileSchema, registryBackup: FileSchema, registryStage: FileSchema, controlBackup: FileSchema, controlStage: FileSchema, markerBackup: FileSchema, markerStage: FileSchema, browserStage: FileSchema.optional() });
const VerifiedReceiptSchema = ReceiptSchema.extend({ backups: z.tuple([z.looseObject({ profileId: z.uuid(), directory: z.string(),
  verifiedBackup: z.looseObject({ manifest: z.looseObject({ backupFileName: z.string() }), manifestSha256: z.string() }) })]) });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function stopAfterReceipt(target: Readonly<{ workspace: string; lifetime: RuntimeLifetimeLock; intent: string }>,
  phase: ControlUpgradePhase, createProbe: BrowserProfileProbeFactory) {
  const { workspace, lifetime, intent } = target;
  const rename = fs.renameSync;
  let fired = false;
  const fault = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
    rename(source, target);
    if (!fired && String(target) === intent && read(intent).phase === phase) { fired = true; throw new Error("fixture stopped after the receipt"); }
  });
  syncBuiltinESMExports();
  try {
    const stopped = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime);
    try {
      await assert.rejects(upgradeStoppedMachineControl(stopped, { plan: false, hostFacts: { primaryDisplay: null } },
        { clock: systemClock, composeInventory: composeStoppedControlCredentialInventory, createProbe }),
        /fixture stopped after the receipt/u);
    } finally { stopped.release(); }
  } finally { fault.mockRestore(); syncBuiltinESMExports(); }
  assert.equal(fired, true);
}

async function stoppedAt(phase: ControlUpgradePhase, options: { retained?: true } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "control-upgrade-steps-")));
  const held: { lifetime: RuntimeLifetimeLock } = { lifetime: await RuntimeLifetimeLock.acquire(0) };
  cleanups.push(async () => { await held.lifetime.close(); rmSync(workspace, { recursive: true, force: true }); });
  const machine = RuntimeAdmission.issue.acquireMachine(workspace, "exclusive", held.lifetime), state = machine.stateRoot;
  machine.release();
  const controlRoot = join(workspace, ".tracker", "control"), control = join(controlRoot, "profile-registry.json");
  const registry = join(state, "machine", "profiles.json"), marker = join(state, "machine", "profile-registry-version.json"), browsers = join(state, "machine", "browser-roots.json");
  const intent = join(controlRoot, "profile-control-upgrade.json"), archives = join(controlRoot, "profile-control-upgrades");
  const priorRegistry = { ...read(registry), schemaVersion: 3 }; write(registry, priorRegistry);
  write(control, { ...read(control), schemaVersion: 5, digest: sha256(Buffer.from(canonicalJsonStringify(priorRegistry))), completedRestores: [] });
  write(marker, { schemaVersion: 6 }); fs.unlinkSync(browsers);
  for (const name of ["credential-keys", "duo-credentials"]) mkdirSync(join(state, "machine", name), { recursive: true, mode: 0o700 });
  if (!existsSync(join(state, "machine", "profile-pepper"))) writeFileSync(join(state, "machine", "profile-pepper"), randomBytes(32), { mode: 0o600 });
  const retained = options.retained === true ? join(archives, `${randomUUID()}.receipt.json`) : undefined;
  if (retained !== undefined) { mkdirSync(archives, { mode: 0o700 }); writeFileSync(retained, "retained historical receipt", { mode: 0o600 }); }
  await stopAfterReceipt({ workspace, lifetime: held.lifetime, intent }, phase, probe);
  await held.lifetime.close(); held.lifetime = await RuntimeLifetimeLock.acquire(0);
  const receipt = ReceiptSchema.parse(read(intent));
  assert.equal(receipt.phase, phase);
  const prefix = join(archives, receipt.operationId);
  return { workspace, held, intent, archives, receipt, prefix, registry, control, browsers, retained };
}

async function profileStoppedAtPublishing() {
  const f = await createHistoricalIncompleteProfileFixture({ keyFormat: "inline" });
  cleanups.push(() => f.close());
  writeStoppedProfileControlPredecessor(f, 1); new FakeKeyringEntry("Relay", f.nativeKeyAccount).deletePassword();
  const controlRoot = join(f.workspace, ".tracker", "control"), intent = join(controlRoot, "profile-control-upgrade.json"), archives = join(controlRoot, "profile-control-upgrades");
  const logNames = ["timeline.db", "dashboard.db"];
  const logFiles = () => Object.fromEntries(logNames.flatMap(name => ["", "-wal", "-shm"].map(suffix => {
    const file = name + suffix, stat = fs.lstatSync(join(f.profileRoot, file), { bigint: true, throwIfNoEntry: false });
    return [file, stat === undefined ? null : [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":")] as const;
  })));
  const before = logFiles();
  await stopAfterReceipt({ workspace: f.workspace, lifetime: f.lifetime, intent }, "publishing", createNativeBrowserProbe);
  assert.deepEqual(logFiles(), before, "stopped backup preserves original log files and SQLite companions");
  const receipt = VerifiedReceiptSchema.parse(read(intent)), [backup] = receipt.backups;
  assert.equal(backup.profileId, f.profileId);
  return { workspace: f.workspace, held: { lifetime: f.lifetime }, intent, archives, receipt, backup, directory: join(archives, backup.directory) };
}

type Stopped = Readonly<{ workspace: string; held: { lifetime: RuntimeLifetimeLock } }>;
type Receipt = z.infer<typeof ReceiptSchema>;

function admits(stopped: Stopped): void {
  const restore = stopped.held.lifetime.beginOfflineMaintenance(stopped.workspace);
  let upgrade: ReturnType<typeof acquireStoppedProfileControlUpgrade> | undefined;
  try {
    upgrade = acquireStoppedProfileControlUpgrade(stopped.workspace, restore, stopped.held.lifetime);
    assert.equal(upgrade.upgradeIntentPresent(), true);
  } finally { upgrade?.release(); restore.release(); }
}

function refuses(stopped: Stopped, expected: string | ((error: unknown) => boolean)): void {
  const restore = stopped.held.lifetime.beginOfflineMaintenance(stopped.workspace);
  try {
    assert.throws(() => acquireStoppedProfileControlUpgrade(stopped.workspace, restore, stopped.held.lifetime),
      typeof expected === "string" ? { message: `runtime-control: ${expected}` } : expected);
  } finally { restore.release(); }
}

describe("stopped control-upgrade receipt refusals", () => {
  it.each(["preparing", "backing-up", "publishing"] as const)("admits an untampered %s receipt", async phase => {
    const stopped = await stoppedAt(phase);
    assert.deepEqual(read(stopped.registry).profiles, []);
    assert.equal(read(stopped.control).schemaVersion, 5);
    admits(stopped);
  });

  it("refuses a receipt from an unsupported schema version", async () => {
    const stopped = await stoppedAt("preparing");
    write(stopped.intent, { ...stopped.receipt, schemaVersion: 2 });
    refuses(stopped, "profile-control-upgrade-pending-conversion-unsupported");
  });

  it("refuses a schema-3 receipt in an unknown phase", async () => {
    const stopped = await stoppedAt("preparing");
    write(stopped.intent, { ...stopped.receipt, phase: "finished" });
    refuses(stopped, error => error instanceof z.ZodError);
  });

  it("refuses a receipt that vanishes between its presence check and its read", async () => {
    const stopped = await stoppedAt("preparing"), lstat = fs.lstatSync;
    let fired = false;
    const vanish = vi.spyOn(fs, "lstatSync").mockImplementation((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (!fired && String(path) === stopped.intent && options?.throwIfNoEntry === false) { fired = true; fs.unlinkSync(stopped.intent); }
      return options === undefined ? lstat(path) : lstat(path, options);
    });
    syncBuiltinESMExports();
    try { refuses(stopped, "profile-control-upgrade-evidence-missing"); }
    finally { vanish.mockRestore(); syncBuiltinESMExports(); }
    assert.equal(fired, true);
  });

  it.each([["is not JSON", "{", SyntaxError], ["is not UTF-8", Buffer.from([0x7b, 0xff, 0x7d]), TypeError]] as const)("refuses a receipt that %s", async (_case, bytes, type) => {
    const stopped = await stoppedAt("preparing");
    writeFileSync(stopped.intent, bytes);
    refuses(stopped, error => error instanceof type);
  });

  it.each([
    ["installation", (receipt: Receipt) => ({ ...receipt, installationId: randomUUID() })],
    ["converted registry", (receipt: Receipt) => {
      const document = z.looseObject({ revision: z.number() }).parse(receipt.document);
      return { ...receipt, document: { ...document, revision: document.revision + 1 } };
    }],
    ["converted control", (receipt: Receipt) => ({ ...receipt, current: { ...z.looseObject({}).parse(receipt.current), digest: "f".repeat(64) } })],
  ] as const)("refuses a receipt whose recorded %s no longer matches its source", async (_case, change) => {
    const stopped = await stoppedAt("preparing");
    write(stopped.intent, change(stopped.receipt));
    refuses(stopped, "profile-control-upgrade-source-changed");
  });

  it("refuses a receipt whose recorded source evidence no longer matches", async () => {
    const stopped = await stoppedAt("preparing");
    write(stopped.intent, { ...stopped.receipt, sourceEvidence: "tampered" });
    refuses(stopped, "profile-control-upgrade-source-changed");
  });

  it("refuses browser roots planned for another installation", async () => {
    const stopped = await stoppedAt("preparing");
    write(stopped.intent, { ...stopped.receipt, browsers: { ...stopped.receipt.browsers, installationId: randomUUID() } });
    refuses(stopped, "profile-control-upgrade-browser-membership");
  });

  it("refuses a backing-up receipt whose backups name an unregistered person", async () => {
    const stopped = await stoppedAt("backing-up"), profileId = randomUUID();
    write(stopped.intent, { ...stopped.receipt, backups: [{ profileId, directory: `${stopped.receipt.operationId}.${profileId}.authority` }] });
    refuses(stopped, "profile-control-upgrade-plan-membership");
  });

  it("refuses an unrecorded file in the backup directory", async () => {
    const stopped = await stoppedAt("preparing");
    writeFileSync(join(stopped.archives, "unrecorded.json"), "{}", { mode: 0o600 });
    refuses(stopped, "profile-control-upgrade-backup-membership");
  });

  it("refuses a changed prior-file backup", async () => {
    const stopped = await stoppedAt("preparing");
    writeFileSync(`${stopped.prefix}.marker.before.json`, JSON.stringify({ schemaVersion: 6 }, null, 1));
    refuses(stopped, "profile-control-upgrade-backup-changed");
  });

  it("refuses a changed retained historical file", async () => {
    const stopped = await stoppedAt("preparing", { retained: true });
    assert.ok(stopped.retained);
    writeFileSync(stopped.retained, "changed retained receipt");
    refuses(stopped, "profile-control-upgrade-retained-changed");
  });

  it("refuses a prior-registry backup that no longer holds the recorded prior registry", async () => {
    const stopped = await stoppedAt("preparing"), path = `${stopped.prefix}.registry.before.json`;
    const document = z.looseObject({ revision: z.number() }).parse(JSON.parse(readFileSync(path, "utf8")));
    const bytes = JSON.stringify({ ...document, revision: document.revision + 1 });
    writeFileSync(path, bytes);
    write(stopped.intent, { ...stopped.receipt, registryBackup: { ...stopped.receipt.registryBackup, digest: sha256(Buffer.from(bytes)) } });
    refuses(stopped, "profile-control-upgrade-backup-diverged");
  });

  it("refuses published browser roots before backing up", async () => {
    const stopped = await stoppedAt("preparing");
    write(stopped.browsers, stopped.receipt.browsers);
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it("refuses a registry stage that is not the recorded stage file", async () => {
    const stopped = await stoppedAt("preparing");
    write(stopped.intent, { ...stopped.receipt, registryStage: { ...stopped.receipt.registryStage, digest: "0".repeat(64) } });
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it("refuses a staged browser document before backing up", async () => {
    const stopped = await stoppedAt("preparing");
    writeFileSync(`${stopped.prefix}.browser.stage`, "{}", { mode: 0o600 });
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it("refuses browser roots published before the publishing phase", async () => {
    const stopped = await stoppedAt("backing-up");
    fs.renameSync(`${stopped.prefix}.browser.stage`, stopped.browsers);
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it("refuses a later stage published before an earlier one", async () => {
    const stopped = await stoppedAt("preparing");
    fs.renameSync(`${stopped.prefix}.control.stage`, stopped.control);
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it("refuses a changed browser stage", async () => {
    const stopped = await stoppedAt("backing-up"), path = `${stopped.prefix}.browser.stage`;
    writeFileSync(path, `${readFileSync(path, "utf8")} `);
    refuses(stopped, "profile-control-upgrade-browser-stage-changed");
  });

  it("refuses a staged registry whose live file is no longer the recorded prior registry", async () => {
    const stopped = await stoppedAt("preparing");
    write(stopped.intent, { ...stopped.receipt, priorRegistry: { ...stopped.receipt.priorRegistry, digest: "0".repeat(64) } });
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it("refuses a published registry whose live file is not the recorded stage", async () => {
    const stopped = await stoppedAt("preparing");
    fs.renameSync(`${stopped.prefix}.registry.stage`, stopped.registry);
    write(stopped.intent, { ...stopped.receipt, registryStage: { ...stopped.receipt.registryStage, digest: "0".repeat(64) } });
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it.each([["backup", "control.before.json", "controlBackup", "profile-control-upgrade-backup-diverged"],
    ["stage", "control.stage", "controlStage", "profile-control-upgrade-stage-diverged"]] as const)(
    "refuses a control %s that no longer holds the recorded control document", async (_role, suffix, field, code) => {
      const stopped = await stoppedAt("preparing"), path = `${stopped.prefix}.${suffix}`;
      const document = z.looseObject({ digest: z.string() }).parse(JSON.parse(readFileSync(path, "utf8")));
      const bytes = JSON.stringify({ ...document, digest: "f".repeat(64) });
      assert.notEqual(document.digest, "f".repeat(64));
      writeFileSync(path, bytes);
      write(stopped.intent, { ...stopped.receipt, [field]: { ...stopped.receipt[field], digest: sha256(Buffer.from(bytes)) } });
      refuses(stopped, code);
    });

  it("refuses a browser stage that no longer holds the recorded browser plan", async () => {
    const stopped = await stoppedAt("backing-up"), path = `${stopped.prefix}.browser.stage`, browserStage = stopped.receipt.browserStage;
    assert.ok(browserStage);
    const document = z.looseObject({ revision: z.number() }).parse(JSON.parse(readFileSync(path, "utf8")));
    const bytes = canonicalJsonStringify({ ...document, revision: document.revision + 1 });
    writeFileSync(path, bytes);
    write(stopped.intent, { ...stopped.receipt, browserStage: { ...browserStage, digest: sha256(Buffer.from(bytes)) } });
    refuses(stopped, "profile-control-upgrade-browser-stage-changed");
  });

  it("refuses a registry stage that no longer holds the recorded registry", async () => {
    const stopped = await stoppedAt("preparing"), path = `${stopped.prefix}.registry.stage`;
    const document = z.looseObject({ revision: z.number() }).parse(JSON.parse(readFileSync(path, "utf8")));
    const bytes = JSON.stringify({ ...document, revision: document.revision + 1 });
    writeFileSync(path, bytes);
    write(stopped.intent, { ...stopped.receipt, registryStage: { ...stopped.receipt.registryStage, digest: sha256(Buffer.from(bytes)) } });
    refuses(stopped, "profile-control-upgrade-stage-diverged");
  });
  it("refuses a browser stage beside already published browser roots", async () => {
    const stopped = await stoppedAt("backing-up");
    fs.copyFileSync(`${stopped.prefix}.browser.stage`, stopped.browsers);
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it.each([["backup", "marker.before.json", "markerBackup", 7], ["stage", "marker.stage", "markerStage", 9]] as const)(
    "refuses a recorded %s marker at the wrong schema version", async (_role, suffix, field, schemaVersion) => {
      const stopped = await stoppedAt("preparing"), bytes = JSON.stringify({ schemaVersion });
      writeFileSync(`${stopped.prefix}.${suffix}`, bytes);
      write(stopped.intent, { ...stopped.receipt, [field]: { ...stopped.receipt[field], digest: sha256(Buffer.from(bytes)) } });
      refuses(stopped, error => error instanceof z.ZodError);
    });

  it("requires the durable conversion plan and verified backup before stopped credential publication", async () => {
    const f = await createHistoricalIncompleteProfileFixture({ keyFormat: "inline" });
    cleanups.push(() => f.close());
    writeStoppedProfileControlPredecessor(f, 1);
    new FakeKeyringEntry("Relay", f.nativeKeyAccount).deletePassword();
    const intent = join(f.workspace, ".tracker", "control", "profile-control-upgrade.json");
    await stopAfterReceipt({ workspace: f.workspace, lifetime: f.lifetime, intent }, "backing-up", createNativeBrowserProbe);
    const stopped = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, f.lifetime);
    try {
      const control = stopped.machine.beginStoppedMachineControlUpgrade(stopped.machine.maintenanceOperation());
      try {
        const claim = control.profileInventory(f.profileId);
        const inventory = RuntimeAdmission.issue.forStoppedControlInventory(claim);
        try {
          const source = inventory.stopped.readStoppedControlCredentialInventorySource(claim);
          const plan = source.pendingPlan();
          assert.ok(plan);
          source.assertCanonicalConversion(source.conversionOperationId, plan.digest);
          const operation = { ...plan.operation, head: { ...plan.operation.head, mac: "0".repeat(64) } };
          const changed = { operation, digest: sha256(Buffer.from(canonicalJsonStringify(operation))) };
          assert.throws(() => publishStoppedCanonicalCredentials(inventory, claim, changed), /profile-control-upgrade-conversion-owner-mismatch/u);
          assert.throws(() => publishStoppedCanonicalCredentials(inventory, claim, plan), /profile-control-upgrade-verified-backup-required/u);
        } finally { inventory.release(); }
      } finally { control.release(); }
    } finally { stopped.release(); }
  });

  it("admits an untampered publishing receipt with a verified backup", async () => {
    const stopped = await profileStoppedAtPublishing();
    assert.equal(stopped.receipt.phase, "publishing");
    assert.equal(z.object({ schemaVersion: z.number() }).parse(stopped.receipt.prior).schemaVersion, 1);
    assert.equal(stopped.receipt.backups.length, 1);
    assert.ok(existsSync(join(stopped.directory, stopped.backup.verifiedBackup.manifest.backupFileName)));
    admits(stopped);
  });

  it("refuses a verified backup in a directory not named for its operation and person", async () => {
    const stopped = await profileStoppedAtPublishing(), directory = `${randomUUID()}.${stopped.backup.profileId}.authority`;
    fs.renameSync(stopped.directory, join(stopped.archives, directory));
    write(stopped.intent, { ...stopped.receipt, backups: [{ ...stopped.backup, directory }] });
    refuses(stopped, "profile-control-upgrade-backup-membership");
  });

  it("refuses a verified backup whose directory is gone", async () => {
    const stopped = await profileStoppedAtPublishing();
    rmSync(stopped.directory, { recursive: true });
    refuses(stopped, "profile-control-upgrade-backup-changed");
  });

  it("refuses a verified backup whose database bytes changed", async () => {
    const stopped = await profileStoppedAtPublishing();
    fs.appendFileSync(join(stopped.directory, stopped.backup.verifiedBackup.manifest.backupFileName), "x");
    refuses(stopped, "profile-control-upgrade-backup-changed");
  });

  it("refuses a verified backup whose manifest digest no longer matches the receipt", async () => {
    const stopped = await profileStoppedAtPublishing();
    write(stopped.intent, { ...stopped.receipt, backups: [{ ...stopped.backup, verifiedBackup: { ...stopped.backup.verifiedBackup, manifestSha256: "0".repeat(64) } }] });
    refuses(stopped, "profile-control-upgrade-backup-changed");
  });

  it.each([
    ["whose closure is unproved", { person: "registered", operation: "receipt", phase: "probing", code: "profile-control-upgrade-browser-closure-unproved" }],
    ["recorded by another operation", { person: "registered", operation: "other", phase: "observed", code: "profile-control-upgrade-browser-membership" }],
    ["for an unregistered person", { person: "unregistered", operation: "receipt", phase: "observed", code: "profile-control-upgrade-browser-membership" }],
  ] as const)("refuses a planned browser root %s", async (_case, { person, operation, phase, code }) => {
    const stopped = await profileStoppedAtPublishing(), profileId = person === "registered" ? stopped.backup.profileId : randomUUID();
    const browsers = z.looseObject({ nextHandle: z.number(), nextGeneration: z.number(), roots: z.array(z.unknown()) }).parse(stopped.receipt.browsers);
    const root = { handle: browsers.nextHandle, profileId, profileRoot: `profiles/${profileId}/browser`, directory: `profiles/${profileId}/browser/commands/sharepoint`,
      owner: { kind: "command", commandId: randomUUID(), requestDigest: "0".repeat(64), system: "sharepoint" }, sessionGeneration: 0, credentialFingerprint: null,
      launch: { launchId: randomUUID(), generation: browsers.nextGeneration, state: "closed" },
      native: { operationId: operation === "receipt" ? stopped.receipt.operationId : randomUUID(), launchId: randomUUID(), generation: browsers.nextGeneration + 1,
        source: { device: 0, inode: 0 }, priorLaunchDigest: "0".repeat(64), phase } };
    write(stopped.intent, { ...stopped.receipt, browsers: { ...browsers, nextHandle: browsers.nextHandle + 1, nextGeneration: browsers.nextGeneration + 2, roots: [...browsers.roots, root] } });
    refuses(stopped, code);
  });
});
