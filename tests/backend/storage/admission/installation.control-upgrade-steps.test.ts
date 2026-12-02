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
import { upgradeStoppedMachineControl } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { composeStoppedControlCredentialInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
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
  registryBackup: FileSchema, registryStage: FileSchema, browserStage: FileSchema.optional() });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** An empty installation whose schema-5 machine control upgrade stopped right after writing a receipt in `phase`. */
async function stoppedAt(phase: ControlUpgradePhase, options: { retained?: true } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "control-upgrade-steps-")));
  const held: { lifetime: RuntimeLifetimeLock } = { lifetime: await RuntimeLifetimeLock.acquire(0) };
  cleanups.push(async () => { await held.lifetime.close(); rmSync(workspace, { recursive: true, force: true }); });
  const machine = RuntimeAdmission.acquireMachine(workspace, "exclusive", held.lifetime), state = machine.stateRoot;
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
  const rename = fs.renameSync;
  let fired = false;
  const fault = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
    rename(source, target);
    if (!fired && String(target) === intent && read(intent).phase === phase) { fired = true; throw new Error("fixture stopped after the receipt"); }
  });
  syncBuiltinESMExports();
  try {
    const stopped = RuntimeAdmission.acquireStoppedMachineControlMaintenance(workspace, held.lifetime);
    try {
      await assert.rejects(upgradeStoppedMachineControl(stopped, { plan: false, hostFacts: { primaryDisplay: null } }, systemClock, composeStoppedControlCredentialInventory, probe),
        /fixture stopped after the receipt/u);
    } finally { stopped.release(); }
  } finally { fault.mockRestore(); syncBuiltinESMExports(); }
  assert.equal(fired, true);
  await held.lifetime.close(); held.lifetime = await RuntimeLifetimeLock.acquire(0);
  const receipt = ReceiptSchema.parse(read(intent));
  assert.equal(receipt.phase, phase);
  const prefix = join(archives, receipt.operationId);
  return { workspace, held, intent, archives, receipt, prefix, browsers, retained };
}

type Stopped = Awaited<ReturnType<typeof stoppedAt>>;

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
    admits(await stoppedAt(phase));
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
    fs.unlinkSync(`${stopped.prefix}.control.stage`);
    refuses(stopped, "profile-control-upgrade-publication-uncertain");
  });

  it("refuses a changed browser stage", async () => {
    const stopped = await stoppedAt("backing-up"), path = `${stopped.prefix}.browser.stage`;
    writeFileSync(path, `${readFileSync(path, "utf8")} `);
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
});
