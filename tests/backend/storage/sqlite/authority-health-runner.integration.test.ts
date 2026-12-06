import { join } from "node:path";
import { createCredentialDoctorWriter } from "../../../support/helpers/credential-doctor-fixtures.js";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";


import { isDeepStrictEqual } from "node:util";
import { afterEach,describe,it,vi } from "vitest";



import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { doctorAuthorityStorage, inspectReadinessSnapshot } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { ProtectedSettingsNameSchema } from "../../../../src/models/config/protected-settings.js";
import { inspectDoctorOffThread } from "../../../../src/backend/storage/sqlite/storage-doctor-worker.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { PreflightObservationChangedError } from "../../../../src/rules/preflight/preflight-admission.js";

const hooks = vi.hoisted(() => ({ offThread: undefined as ((run: () => Promise<unknown>) => Promise<unknown>) | undefined, beforePresence: undefined as (() => void) | undefined, inspectImage: undefined as (() => void) | undefined }));
vi.mock("../../../../src/backend/storage/sqlite/authority-stopped-reads.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/authority-stopped-reads.js")>();
  return { ...actual, inspectExistingDatabaseReadOnly: (...args: Parameters<typeof actual.inspectExistingDatabaseReadOnly>) => {
    hooks.inspectImage?.();
    return actual.inspectExistingDatabaseReadOnly(...args);
  } };
});
vi.mock("../../../../src/backend/storage/sqlite/storage-doctor-worker.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/storage-doctor-worker.js")>();
  return { ...actual, inspectDoctorOffThread: (...args: Parameters<typeof actual.inspectDoctorOffThread>) =>
    hooks.offThread === undefined ? actual.inspectDoctorOffThread(...args) : hooks.offThread(() => actual.inspectDoctorOffThread(...args)) };
});
vi.mock("../../../../src/backend/storage/configuration/credential-store.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/configuration/credential-store.js")>();
  return { ...actual, observeCredentialPresence: (...args: Parameters<typeof actual.observeCredentialPresence>) => {
    hooks.beforePresence?.();
    return actual.observeCredentialPresence(...args);
  } };
});

const COMMAND_ID = "11111111-1111-4111-8111-111111111111";
const WRITE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  hooks.offThread = undefined; hooks.beforePresence = undefined; hooks.inspectImage = undefined;
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

const { fixture, snapshot } = createCredentialDoctorFixtures(cleanups);

const writeCredentials = createCredentialDoctorWriter(COMMAND_ID, WRITE_ID);
const CONTEXT = { signal: new AbortController().signal, timeoutMs: 10_000, deadlineMonotonicMs: 10_000, redaction: "presence-only" as const };



describe("credential presence doctor", () => {

  it("reports the same presence facts through authority.health and fails unreadable closed", async () => {
    const f = await fixture();
    writeCredentials(f, { ucpathUserId: { set: "Protected Doctor Canary" } });
    const runner = new AuthorityHealthPreflightRunner(f.admission,f.options, undefined, f.credentialStore);
    const context = {
      signal: new AbortController().signal,
      timeoutMs: 10_000,
      deadlineMonotonicMs: 10_000,
      redaction: "presence-only" as const,
    };
    const before = snapshot(f.machineRoot), controlBefore = snapshot(join(f.workspace, ".tracker", "control"));
    const observation = await runner.run(context);
    assert.ok(isDeepStrictEqual(snapshot(f.machineRoot), before), "preflight changed source inventory or bytes");
    assert.ok(isDeepStrictEqual(snapshot(join(f.workspace, ".tracker", "control")), controlBefore), "preflight changed control bytes");
    for (const name of ProtectedSettingsNameSchema.options) {
      assert.ok(observation.summary.includes(
        `${name}=${name === "ucpathUserId" ? "present" : "absent"}`,
      ));
    }
    assert.equal(observation.summary.includes("Protected Doctor Canary"), false);

    chmodSync(f.credentialPath, 0o644);
    const unavailable = await runner.run(context);
    assert.equal(unavailable.state, "unhealthy");
    assert.ok(unavailable.summary.includes("could not be verified read-only"));
    assert.equal(unavailable.summary.includes(f.root), false);
  });
});

describe("authority.health readiness pass", () => {
  it("does not verify retained backups", async () => {
    const f = await fixture();
    const backups = await new AuthorityBackupService(f.admission, f.database, { directory: f.options.backupDirectory })
      .request({ trigger: "schema-migration", requiredGeneration: f.database.getMeta().authorityGeneration });
    const manifest = backups.manifests[0];
    assert.ok(manifest !== undefined);
    appendFileSync(join(f.options.backupDirectory, manifest.backupFileName), "tampered");

    const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore).run(CONTEXT);

    assert.equal(observation.state, "healthy");
    assert.doesNotMatch(observation.summary, /backup/i);
  });

  it("does not decode workbook payloads that the full doctor still rejects", async () => {
    const f = await fixture();
    const created = createWorkbookLibraryService({ sync: unexpectedWorkbookSync, repository: f.database.authority.workbooks, clock: systemClock })
      .create({ name: "Roster.xlsx", themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: "People", width: 1, hidden: [], rows: [{ id: "row", cells: [{ value: "EID" }] }] }] });
    const raw = new DatabaseSync(f.options.authorityPath, { timeout: 1_000 });
    try { raw.prepare("UPDATE workbook_library SET payload_json='{}' WHERE id=?").run(created.libraryId); } finally { raw.close(); }

    const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore).run(CONTEXT);
    const full = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore);

    assert.equal(observation.state, "healthy", observation.summary);
    assert.equal(full.authority.state, "degraded");
  });
});

it("rechecks an owner's companions after both a healthy and an unhealthy readiness pass", async () => {
  const f = await fixture();
  const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database);
  const journal = `${f.options.authorityPath}-journal`;
  const initial = await runner.run(CONTEXT);
  assert.equal(initial.state, "healthy", initial.summary);
  writeFileSync(journal, "unsettled", { flag: "wx", mode: 0o600 });
  try {
    const blocked = await runner.run(CONTEXT);
    assert.equal(blocked.state, "unhealthy");
    assert.match(blocked.summary, /authority-unavailable/u);
  } finally {
    unlinkSync(journal);
  }
  const restored = await runner.run(CONTEXT);
  assert.equal(restored.state, "healthy", restored.summary);
});

describe("live readiness with an attached owner", () => {
  it("retains an unproved worker closure on the admission, which then refuses release", async () => {
    const f = await fixture();
    const closeProfile = cleanups.splice(-2, 1)[0];
    cleanups.push(async () => { await assert.rejects(Promise.resolve().then(closeProfile), hasUnprovedSourceClosure); });
    hooks.offThread = () => Promise.resolve({ kind: "closure-unproved" });
    await assert.rejects(new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database).run(CONTEXT), hasUnprovedSourceClosure);
    assert.throws(() => f.admission.release(), hasUnprovedSourceClosure);
  });

  it("lets the worker's unproved reader closure escape as closure-unproved instead of a degraded finding", async () => {
    const f = await fixture();
    hooks.inspectImage = () => { throw new AuthoritySourceClosureUnprovedError([new Error("reader close failed")]); };
    assert.throws(() => inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100 }), hasUnprovedSourceClosure);
  });

  it("ends a failed or aborted worker and serves the next pass from a fresh one", async () => {
    const f = await fixture();
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database);
    // An out-of-contract request makes the worker throw while handling it.
    await assert.rejects(inspectDoctorOffThread({ path: f.options.authorityPath, busyTimeoutMs: 100, preserved: Array.from({ length: 129 }, (_, index) => String(index)) }),
      /storage-doctor-worker-failed/u);
    assert.equal((await runner.run(CONTEXT)).state, "healthy");
    const aborted = new AbortController();
    hooks.offThread = run => { const pending = run(); aborted.abort(new Error("operator cancelled")); return pending; };
    await assert.rejects(runner.run({ ...CONTEXT, signal: aborted.signal }), /operator cancelled|aborted/u);
    hooks.offThread = undefined;
    const after = await runner.run(CONTEXT);
    assert.equal(after.state, "healthy", after.summary);
  });

  it("reports an unsafe preserved directory as an invalid span stream", async () => {
    const f = await fixture();
    mkdirSync(join(f.root, "backups"), { recursive: true, mode: 0o700 });
    symlinkSync(join(f.root, "absent"), join(f.root, "backups", "suspects"));
    const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database).run(CONTEXT);
    assert.equal(observation.state, "unhealthy");
    assert.match(observation.summary, /span-stream-invalid/u);
  });

  it("treats a preserved directory that turns unsafe during the pass as a changed observation", async () => {
    const f = await fixture();
    const suspects = join(f.root, "backups", "suspects");
    mkdirSync(suspects, { recursive: true, mode: 0o700 });
    hooks.offThread = run => { writeFileSync(join(suspects, "unexpected"), "", { mode: 0o600 }); return run(); };
    await assert.rejects(new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database).run(CONTEXT), PreflightObservationChangedError);
  });

  it("treats a store that becomes available during the pass as a changed observation", async () => {
    const f = await fixture();
    const journal = `${f.options.authorityPath}-journal`;
    writeFileSync(journal, "unsettled", { flag: "wx", mode: 0o600 });
    hooks.beforePresence = () => { unlinkSync(journal); };
    await assert.rejects(new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database).run(CONTEXT), PreflightObservationChangedError);
  });
});
