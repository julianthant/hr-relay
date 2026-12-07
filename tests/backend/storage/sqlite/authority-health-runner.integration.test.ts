import { join } from "node:path";
import { createCredentialDoctorWriter } from "../../../support/helpers/credential-doctor-fixtures.js";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
import type { ReadinessSnapshotRequest } from "../../../../src/backend/storage/sqlite/storage-doctor-worker.js";
import { COMMAND_FIXTURES, UUID_1 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

const hooks = vi.hoisted(() => ({ offThread: undefined as ((run: () => Promise<unknown>) => Promise<unknown>) | undefined, beforePresence: undefined as (() => void) | undefined, inspectImage: undefined as (() => void) | undefined,
  rowScans: 0, requests: [] as ReadinessSnapshotRequest[] }));
vi.mock("../../../../src/backend/storage/sqlite/authority-stored-rows.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/authority-stored-rows.js")>();
  return { ...actual, validateAuthorityRecordSchemas: (...args: Parameters<typeof actual.validateAuthorityRecordSchemas>) => {
    hooks.rowScans += 1;
    return actual.validateAuthorityRecordSchemas(...args);
  } };
});
vi.mock("../../../../src/backend/storage/sqlite/authority-stopped-reads.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/authority-stopped-reads.js")>();
  return { ...actual, inspectExistingDatabaseReadOnly: (...args: Parameters<typeof actual.inspectExistingDatabaseReadOnly>) => {
    hooks.inspectImage?.();
    return actual.inspectExistingDatabaseReadOnly(...args);
  } };
});
vi.mock("../../../../src/backend/storage/sqlite/storage-doctor-worker.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/storage-doctor-worker.js")>();
  return { ...actual, inspectDoctorOffThread: (...args: Parameters<typeof actual.inspectDoctorOffThread>) => {
    hooks.requests.push(args[0]);
    return hooks.offThread === undefined ? actual.inspectDoctorOffThread(...args) : hooks.offThread(() => actual.inspectDoctorOffThread(...args));
  } };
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
  hooks.offThread = undefined; hooks.beforePresence = undefined; hooks.inspectImage = undefined; hooks.rowScans = 0; hooks.requests = [];
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

const { fixture, snapshot } = createCredentialDoctorFixtures(cleanups);

const writeCredentials = createCredentialDoctorWriter(COMMAND_ID, WRITE_ID);
const CONTEXT = { signal: new AbortController().signal, timeoutMs: 10_000, deadlineMonotonicMs: 10_000, redaction: "presence-only" as const };

function changePosition(path: string) {
  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    const sequence = raw.prepare("SELECT seq FROM sqlite_sequence WHERE name='authority_changes'").get();
    const cookie = raw.prepare("PRAGMA schema_version").get();
    return { changeLogSeq: Number(sequence?.seq ?? 0), schemaCookie: Number(cookie?.schema_version) };
  } finally { raw.close(); }
}

function lastAdmitted() {
  const request = hooks.requests.at(-1);
  assert.ok(request !== undefined, "readiness sent no worker request");
  return request.admitted;
}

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
    const backups = await new AuthorityBackupService(f.admission, f.database.backup, { directory: f.options.backupDirectory })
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
  const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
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
    await assert.rejects(new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT), hasUnprovedSourceClosure);
    assert.throws(() => f.admission.release(), hasUnprovedSourceClosure);
  });

  it("lets the worker's unproved reader closure escape as closure-unproved instead of a degraded finding", async () => {
    const f = await fixture();
    hooks.inspectImage = () => { throw new AuthoritySourceClosureUnprovedError([new Error("reader close failed")]); };
    assert.throws(() => inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100 }), hasUnprovedSourceClosure);
  });

  it("ends a failed or aborted worker and serves the next pass from a fresh one", async () => {
    const f = await fixture();
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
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

  it("hands the worker only private copies that stay on disk until the worker replies", async () => {
    const f = await fixture();
    const suspects = join(f.root, "backups", "suspects");
    mkdirSync(suspects, { recursive: true, mode: 0o700 });
    const suspect = join(suspects, `suspect-${"2".repeat(17)}-${UUID_1}.sqlite`);
    const live = new DatabaseSync(f.options.authorityPath, { readOnly: true });
    try { live.exec(`VACUUM INTO '${suspect}'`); } finally { live.close(); }
    chmodSync(suspect, 0o600);
    const seen: { path: string; atStart: boolean; atReply: boolean }[] = [];
    hooks.offThread = async run => {
      const request = hooks.requests.at(-1);
      assert.ok(request !== undefined, "readiness sent no worker request");
      const paths = [request.path, ...(request.preserved ?? [])];
      const atStart = paths.map(path => existsSync(path));
      const reply = await run();
      paths.forEach((path, index) => seen.push({ path, atStart: atStart[index] === true, atReply: existsSync(path) }));
      return reply;
    };
    const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT);
    assert.equal(observation.state, "healthy", observation.summary);
    assert.equal(seen.length, 2, "readiness did not hand the worker the authority and suspect images");
    for (const image of seen) {
      assert.ok(![f.options.authorityPath, suspect].includes(image.path), image.path);
      assert.deepEqual({ atStart: image.atStart, atReply: image.atReply }, { atStart: true, atReply: true }, image.path);
    }
  });

  it("reports an unsafe preserved directory as an invalid span stream", async () => {
    const f = await fixture();
    mkdirSync(join(f.root, "backups"), { recursive: true, mode: 0o700 });
    symlinkSync(join(f.root, "absent"), join(f.root, "backups", "suspects"));
    const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT);
    assert.equal(observation.state, "unhealthy");
    assert.match(observation.summary, /span-stream-invalid/u);
  });

  it("treats a preserved directory that turns unsafe during the pass as a changed observation", async () => {
    const f = await fixture();
    const suspects = join(f.root, "backups", "suspects");
    mkdirSync(suspects, { recursive: true, mode: 0o700 });
    hooks.offThread = run => { writeFileSync(join(suspects, "unexpected"), "", { mode: 0o600 }); return run(); };
    await assert.rejects(new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT), PreflightObservationChangedError);
  });

  it("treats a store that becomes available during the pass as a changed observation", async () => {
    const f = await fixture();
    const journal = `${f.options.authorityPath}-journal`;
    writeFileSync(journal, "unsettled", { flag: "wx", mode: 0o600 });
    hooks.beforePresence = () => { unlinkSync(journal); };
    await assert.rejects(new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT), PreflightObservationChangedError);
  });
});

describe("readiness through the owner's admitted change log", () => {
  it("skips the row-schema scan for an image at the owner's admitted position", async () => {
    const f = await fixture();
    hooks.rowScans = 0;
    const report = inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100, admitted: changePosition(f.options.authorityPath) });
    assert.equal(report.authority.state, "healthy");
    assert.equal(hooks.rowScans, 0);
  });

  it.each([
    ["a changed schema cookie", (position: ReturnType<typeof changePosition>) => ({ ...position, schemaCookie: position.schemaCookie + 1 })],
    ["a different change-log position", (position: ReturnType<typeof changePosition>) => ({ ...position, changeLogSeq: position.changeLogSeq + 1 })],
    ["no admitted position", () => undefined],
  ])("runs the full row-schema scan for an image with %s", async (_name, admittedFor) => {
    const f = await fixture();
    hooks.rowScans = 0;
    const admitted = admittedFor(changePosition(f.options.authorityPath));
    const report = inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100, ...(admitted === undefined ? {} : { admitted }) });
    assert.equal(report.authority.state, "healthy");
    assert.equal(hooks.rowScans, 1);
  });

  it("runs the full pass on a malformed row another connection wrote after the owner's last check, and caches no failure", async () => {
    const f = await fixture();
    f.database.authority.commands.insert(COMMAND_FIXTURES[0]);
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    const healthy = await runner.run(CONTEXT);
    assert.equal(healthy.state, "healthy", healthy.summary);
    assert.deepEqual(lastAdmitted(), changePosition(f.options.authorityPath));

    const raw = new DatabaseSync(f.options.authorityPath, { timeout: 1_000 });
    try {
      const original = raw.prepare("SELECT request_json FROM commands WHERE id=?").get(UUID_1)?.request_json;
      assert.ok(typeof original === "string");
      raw.prepare("UPDATE commands SET request_json=? WHERE id=?").run(JSON.stringify({ family: "start" }), UUID_1);
      const refused = await runner.run(CONTEXT);
      assert.equal(refused.state, "unhealthy");
      assert.match(refused.summary, /authority database is degraded/u);
      assert.equal(lastAdmitted(), undefined);
      raw.prepare("UPDATE commands SET request_json=? WHERE id=?").run(original, UUID_1);
    } finally { raw.close(); }

    const repaired = await runner.run(CONTEXT);
    assert.equal(repaired.state, "healthy", repaired.summary);
    assert.deepEqual(lastAdmitted(), changePosition(f.options.authorityPath));
  });
});
