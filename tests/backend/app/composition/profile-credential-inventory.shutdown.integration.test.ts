import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, vi } from "vitest";
import { dashboardStopCauses } from "../../../../src/backend/app/bootstrap/process-crash.js";
import { composeProfileClosureInventory } from "../../../../src/backend/app/composition/profile-credential-inventory.js";
import { composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { createContentAddressedArtifactWriter, decodeStoredArtifact } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createDiagnosticCaptureService } from "../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { failure, foundationFixture, terminalizeFixtureFailure } from "../../../support/helpers/database-foundation/fixtures.js";
import { stopSyntheticDatabaseWorkers } from "../../../support/helpers/synthetic-database-admission.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

async function shutdownFixture() {
  const f = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const hostFacts = { primaryDisplay: null };
  const credentials = boundProfileCredentials(f.admission);
  const context = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission, credentials, clock, hostFacts });
  const inventory = composeProfileClosureInventory({ admission: f.admission, database: context.database, clock, hostFacts });
  return { f, context, inventory };
}

it("shutdown waits for evidence publication to remove its temporary hard link and refuses a lasting second link", async () => {
  const { f, context, inventory } = await shutdownFixture();
  const bytes = Buffer.from("synthetic evidence");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const path = join(f.admission.artifactRoot, `${digest}.artifact`);
  const custody = context.database.custody;
  const read = custody.readProfileResourceCustody.bind(custody);
  const spy = vi.spyOn(custody, "readProfileResourceCustody");
  let shutdown: Promise<{ error: unknown } | void> | undefined;
  try {
    const writer = createContentAddressedArtifactWriter({
      admission: f.admission,
      injectFault(step) {
        if (step !== "published") return;
        assert.equal(lstatSync(path).nlink, 2);
        const { ref } = decodeStoredArtifact(JSON.parse(readFileSync(path, "utf8")), digest);
        spy.mockImplementation(() => ({ ...read(), artifactReferences: [ref] }));
        shutdown = inventory.prepareShutdown().catch((error: unknown) => ({ error }));
        assert.equal(lstatSync(path).nlink, 2);
      },
    });
    await writer.put(bytes, { mediaType: "text/plain" });
    assert.ok(shutdown);
    assert.equal(lstatSync(path).nlink, 1);
    const refusal = await shutdown;
    if (refusal) throw refusal.error;
    const lateWriter = createContentAddressedArtifactWriter({ admission: f.admission });
    await assert.rejects(lateWriter.put(bytes, { mediaType: "text/plain" }), /artifact-writer-closed/u);
    linkSync(path, join(f.admission.artifactRoot, "second-link"));
    await assert.rejects(inventory.prepareShutdown(), (error: unknown) =>
      error instanceof Error && error.message === "profile-inventory-path-unsafe"
      && error.cause instanceof Error && error.cause.message === "profile-inventory-link-count");
  } finally {
    spy.mockRestore();
    await context.account.close();
    context.database.close();
    await f.close();
  }
});

it("shuts down after a committed screenshot fails readback while its staging link is still present", async () => {
  const f = await foundationFixture();
  try {
    const { admission } = f.profile;
    const bytes = Buffer.from("synthetic screenshot");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const path = join(admission.artifactRoot, `${digest}.artifact`);
    const bundles = f.db.authority.diagnosticBundles;
    const readError = new Error("committed-read-failed");
    const service = createDiagnosticCaptureService({
      artifacts: createContentAddressedArtifactWriter({ admission }),
      clock: f.clock, ids: { uuid: randomUUID },
      authority: { diagnosticBundles: { ...bundles, get(id) {
        assert.equal(bundles.get(id)?.attachments[0]?.digest, digest);
        assert.equal(lstatSync(path).nlink, 2);
        throw readError;
      } } },
    });
    await assert.rejects(service.capture({
      trigger: "operator-request", requestedBy: "local-operator", runId: f.run.envelope.runId,
      configFingerprint: f.snapshot.fingerprint, descriptorFingerprint: f.run.envelope.contractFingerprint, fields: [],
      attachments: [{ kind: "screenshot", mediaType: "image/png", sensitivity: "restricted", bytes, width: 1, height: 1 }],
    }), (error: unknown) => error === readError);
    terminalizeFixtureFailure(f, f.run, failure());
    stopSyntheticDatabaseWorkers({ database: f.db, path: f.path });
    const inventory = composeProfileClosureInventory({ admission, database: f.db, clock: f.clock, hostFacts: { primaryDisplay: null } });
    await inventory.prepareShutdown();
    assert.equal(lstatSync(path).nlink, 1);
    const attachment = bundles.listByRun(f.run.envelope.runId)[0]?.attachments[0];
    assert.equal(attachment?.digest, digest);
    const saved = decodeStoredArtifact(JSON.parse(readFileSync(path, "utf8")), digest);
    assert.deepEqual(saved.bytes, Uint8Array.from(bytes));
    assert.equal(saved.ref.id, attachment?.artifactId);
  } finally {
    await f.dispose();
  }
});

it.each(["hard-linked", "logout"])("keeps the strict boot log check for %s", async scenario => {
  const { f, context, inventory } = await shutdownFixture();
  const directory = join(f.stateRoot, "logs");
  const path = join(directory, "boot.jsonl");
  const list = fs.readdirSync;
  const spy = vi.spyOn(fs, "readdirSync").mockImplementation((...args) => {
    const entries = list(...args);
    if (args[0] === directory) {
      if (scenario === "hard-linked") linkSync(path, join(f.stateRoot, "second-link"));
      else unlinkSync(path);
    }
    return entries;
  });
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(path, "synthetic", { flag: "wx", mode: 0o600 });
    syncBuiltinESMExports();
    if (scenario === "logout") await assert.rejects(inventory.prepare(), { code: "ENOENT" });
    else await assert.rejects(inventory.prepareShutdown(), /profile-inventory-path-unsafe/u);
    assert.equal(spy.mock.calls.filter(([name]) => name === directory).length, 1);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    await context.account.close();
    context.database.close();
    await f.close();
  }
});

it.skipIf(process.platform === "win32").each([
  ["artifacts", "link-count", "evidence"],
  ["credentials", "owner", "credential"],
  ["backups", "mode", "database"],
  ["browsers", "type", "browser"],
  ["logs", "symlink", "other"],
])("reports the %s refusal for %s without the entry name", async (folder, check, kind) => {
  const { f, context, inventory } = await shutdownFixture();
  const directory = join(f.stateRoot, folder);
  const path = join(directory, "invented-private-entry.bin");
  const stat = fs.lstatSync;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation((target, options) => {
    const info = stat(target, options);
    if (target !== path || info === undefined) return info;
    if (check === "link-count") info.nlink = 2;
    if (check === "owner") info.uid = Number(info.uid) + 1;
    if (check === "mode") info.mode = 0o100666;
    if (check === "type") info.isFile = () => false;
    if (check === "symlink") info.isSymbolicLink = () => true;
    return info;
  });
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(path, "synthetic", { flag: "wx", mode: 0o600 });
    syncBuiltinESMExports();
    await assert.rejects(inventory.prepareShutdown(), (error: unknown) => {
      const causes = dashboardStopCauses(error);
      assert.deepEqual(causes[0], { name: "ProfileInventoryRefused", code: "INTERNAL_FAILURE", origin: `unsafe-${check}-${kind}` });
      assert.ok(!JSON.stringify(causes).includes(f.stateRoot));
      assert.doesNotMatch(JSON.stringify(causes), /invented-private-entry/u);
      return true;
    });
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
    await context.account.close();
    context.database.close();
    await f.close();
  }
});
