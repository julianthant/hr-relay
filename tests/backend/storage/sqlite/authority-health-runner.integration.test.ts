import { dirname, join } from "node:path";
import { createCredentialDoctorWriter } from "../../../support/helpers/credential-doctor-fixtures.js";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import { afterEach,describe,it,vi } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { NativeCommandAuditSchema } from "../../../../src/backend/storage/sqlite/command-record-row.js";
import { doctorAuthorityStorage, inspectReadinessSnapshot } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { ProtectedSettingsNameSchema } from "../../../../src/models/config/protected-settings.js";
import { IDLE_DOCTOR_WORKER_MS, inspectDoctorOffThread } from "../../../../src/backend/storage/sqlite/storage-doctor-worker.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { PreflightObservationChangedError } from "../../../../src/rules/preflight/preflight-admission.js";
import type { ReadinessSnapshotRequest } from "../../../../src/backend/storage/sqlite/storage-doctor-worker.js";
import { COMMAND_FIXTURES } from "../../../support/fixtures/phase1c-command-fixtures.js";
import { CONFIG_SNAPSHOT, LATER, UUID_1, UUID_2, UUID_3 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, START_PLAN } from "../../../support/fixtures/phase1f-run-fixtures.js";
const hooks = vi.hoisted(() => ({ offThread: undefined as ((run: () => Promise<unknown>) => Promise<unknown>) | undefined, beforePresence: undefined as (() => void) | undefined, inspectImage: undefined as (() => void) | undefined,
  rowScans: 0, referenceScans: 0, spanReads: 0, requests: [] as ReadinessSnapshotRequest[],
  inspectedPath: undefined as string | undefined, copiedImages: [] as string[] }));
vi.mock("../../../../src/backend/storage/sqlite/readonly-authority-copy.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/readonly-authority-copy.js")>();
  return { ...actual, copyAuthorityFilesSync: (...args: Parameters<typeof actual.copyAuthorityFilesSync>) => {
    hooks.copiedImages.push(...args[0].sources.map(source => source.path));
    return actual.copyAuthorityFilesSync(...args);
  } };
});
vi.mock("../../../../src/backend/storage/sqlite/authority-stored-rows.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/authority-stored-rows.js")>();
  return { ...actual, assertRunReferences: (...args: Parameters<typeof actual.assertRunReferences>) => {
    hooks.referenceScans += 1;
    actual.assertRunReferences(...args);
  }, validateAuthorityRecordSchemas: (...args: Parameters<typeof actual.validateAuthorityRecordSchemas>) => {
    hooks.rowScans += 1;
    return actual.validateAuthorityRecordSchemas(...args);
  } };
});
vi.mock("../../../../src/backend/storage/sqlite/authority-stopped-reads.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/authority-stopped-reads.js")>();
  return { ...actual, inspectSpanRunAuthorityReadOnly: (...args: Parameters<typeof actual.inspectSpanRunAuthorityReadOnly>) => {
    hooks.spanReads += 1;
    return actual.inspectSpanRunAuthorityReadOnly(...args);
  }, inspectExistingDatabaseReadOnly: (...[path, busy, workbook, options]: Parameters<typeof actual.inspectExistingDatabaseReadOnly>) => {
    hooks.inspectImage?.();
    return actual.inspectExistingDatabaseReadOnly(path, busy, workbook, {
      ...options, onInspectedImage(location) { hooks.inspectedPath = location; options?.onInspectedImage?.(location); },
    });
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
  hooks.offThread = undefined; hooks.beforePresence = undefined; hooks.inspectImage = undefined; hooks.rowScans = 0; hooks.referenceScans = 0;
  hooks.spanReads = 0; hooks.requests = []; hooks.inspectedPath = undefined; hooks.copiedImages = [];
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups.length = 0;
});

const { fixture, snapshot } = createCredentialDoctorFixtures(cleanups);

const writeCredentials = createCredentialDoctorWriter(COMMAND_ID, WRITE_ID);
const CONTEXT = { signal: new AbortController().signal, timeoutMs: 10_000, deadlineMonotonicMs: 10_000, redaction: "presence-only" as const };

function headerFreeDigest(image: Uint8Array) {
  return hash("sha256", Buffer.from(image).fill(0, 24, 28).fill(0, 40, 44).fill(0, 92, 100));
}

function writeOwnerImage(f: Awaited<ReturnType<typeof fixture>>) {
  const directory = mkdtempSync(join(tmpdir(), "owner-image-"));
  cleanups.push(() => { rmSync(directory, { recursive: true, force: true }); });
  const path = join(directory, "image.db");
  return { path, image: f.database.backup.writeCommittedImage(path) };
}

function ownerProof(f: Awaited<ReturnType<typeof fixture>>) {
  const proof = writeOwnerImage(f).image?.startupProof;
  assert.ok(proof, "owner did not issue a startup proof");
  return proof;
}

function lastRequest() {
  const request = hooks.requests.at(-1);
  assert.ok(request !== undefined, "readiness sent no worker request");
  return request;
}

function preserveAuthority(f: Awaited<ReturnType<typeof fixture>>) {
  const suspects = join(f.root, "backups", "suspects");
  mkdirSync(suspects, { recursive: true, mode: 0o700 });
  const suspect = join(suspects, `suspect-${"2".repeat(17)}-${UUID_1}.sqlite`);
  using live = new DatabaseSync(f.options.authorityPath, { readOnly: true });
  live.exec(`VACUUM INTO '${suspect}'`);
  chmodSync(suspect, 0o600);
  return suspect;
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
    let ownerImageCause: string;
    const classify = (error: unknown): never => {
      const cause: unknown = error instanceof Error ? error.cause ?? error : undefined;
      const detail = typeof cause === "object" && cause !== null && "output" in cause ? cause.output : cause instanceof Error ? ("code" in cause ? cause.code : cause.message) : undefined;
      ownerImageCause = /owner-image-(?:(?:source|companion|schema-cookie)-mismatch|source-handle-unproved)|authority-image-inside-transaction|database is locked|database is busy|disk I\/O error|unable to open database file|ETIMEDOUT|EAGAIN|ENOMEM|EACCES|EMFILE|ENFILE|ENOSPC|SIGKILL/u.exec(typeof detail === "string" ? detail : "")?.[0] ?? "unclassified";
      throw error;
    };
    const observed = (image: ReturnType<typeof f.database.backup.writeCommittedImage>) => image && { ...image, copied: image.copied?.catch(classify) };
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, {
      writeCommittedImage(...args) {
        try { return observed(f.database.backup.writeCommittedImage(...args)); } catch (error) { return classify(error); }
      },
    });
    await assert.rejects(inspectDoctorOffThread({ path: f.options.authorityPath, busyTimeoutMs: 100, preserved: Array.from({ length: 129 }, (_, index) => String(index)) }),
      /storage-doctor-worker-failed/u);
    assert.equal((await runner.run(CONTEXT)).state, "healthy");
    const aborted = new AbortController();
    hooks.offThread = run => { const pending = run(); aborted.abort(new Error("operator cancelled")); return pending; };
    await assert.rejects(runner.run({ ...CONTEXT, signal: aborted.signal }), /operator cancelled|aborted/u);
    hooks.offThread = undefined; ownerImageCause = "none";
    const after = await runner.run(CONTEXT);
    assert.equal(after.state, "healthy", `${after.summary}; owner-image child cause: ${ownerImageCause}`);
  });

  it("hands the worker only private copies that stay on disk until the worker replies", async () => {
    const f = await fixture();
    const suspect = preserveAuthority(f);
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
    assert.equal(existsSync(`${suspect}-wal`), false);
    assert.equal(existsSync(`${suspect}-shm`), false);
  });

  it("opens host-owned images in place and releases them after inspection", async () => {
    const f = await fixture();
    const suspect = preserveAuthority(f);
    writeFileSync(`${suspect}-wal`, "", { mode: 0o600 });
    hooks.offThread = async () => ({ kind: "result", evidence: inspectReadinessSnapshot(lastRequest()) });
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    const observation = await runner.run(CONTEXT);
    assert.equal(observation.state, "healthy", observation.summary);
    const { path, pointInTime, preserved } = lastRequest();
    assert.equal(pointInTime, true);
    assert.equal(hooks.inspectedPath, path);
    assert.equal(existsSync(dirname(path)), false);
    assert.equal(preserved?.length, 1);
    for (const image of preserved ?? []) {
      assert.equal(hooks.copiedImages.includes(image), false);
      assert.equal(existsSync(dirname(image)), false);
    }
    assert.equal(existsSync(`${suspect}-shm`), false);
    assert.throws(() => inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100, pointInTime: true }),
      /authority-readiness-image-not-private/u);
  });

  it.each(["linked", "changed"] as const)("refuses a %s host-owned image", async damage => {
    const f = await fixture();
    hooks.offThread = async () => {
      if (damage === "linked") linkSync(lastRequest().path, join(dirname(lastRequest().path), "second-link"));
      else hooks.inspectImage = () => appendFileSync(lastRequest().path, "changed");
      return { kind: "result", evidence: inspectReadinessSnapshot(lastRequest()) };
    };
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    await assert.rejects(runner.run(CONTEXT), PreflightObservationChangedError);
  });

  it("reports an unsafe preserved directory as an invalid span stream", async () => {
    const f = await fixture();
    mkdirSync(join(f.root, "backups"), { recursive: true, mode: 0o700 });
    symlinkSync(join(f.root, "absent"), join(f.root, "backups", "suspects"));
    const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT);
    assert.equal(observation.state, "unhealthy");
    assert.match(observation.summary, /span-stream-invalid/u);
  });

  it("treats an unsafe preserved directory as a changed observation and keeps the last accepted proof", async () => {
    const f = await fixture();
    const suspects = join(f.root, "backups", "suspects");
    mkdirSync(suspects, { recursive: true, mode: 0o700 });
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    assert.equal((await runner.run(CONTEXT)).state, "healthy");

    const unexpected = join(suspects, "unexpected");
    hooks.offThread = async run => {
      const reply = await run();
      writeFileSync(unexpected, "", { mode: 0o600 });
      return reply;
    };
    await assert.rejects(runner.run(CONTEXT), PreflightObservationChangedError);
    const prior = lastRequest().proofToken;
    assert.ok(typeof prior === "string");

    hooks.offThread = undefined;
    unlinkSync(unexpected);
    assert.equal((await runner.run(CONTEXT)).state, "healthy");
    assert.equal(lastRequest().proofToken, prior);
  });

  it("treats a store that becomes available during the pass as a changed observation", async () => {
    const f = await fixture();
    const journal = `${f.options.authorityPath}-journal`;
    writeFileSync(journal, "unsettled", { flag: "wx", mode: 0o600 });
    hooks.beforePresence = () => { unlinkSync(journal); };
    await assert.rejects(new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT), PreflightObservationChangedError);
  });
});

describe("readiness through the owner's startup image proof", () => {
  it("validates the identical command outcome and audit payload once during a full inspection", async () => {
    const f = await fixture();
    const request = COMMAND_FIXTURES[0];
    f.database.withAuthorityTransaction(({ commands, commandAudits }) => {
      commands.insert(request);
      commandAudits.insert({ auditId: UUID_3, request, completedAt: LATER, versionChanges: [], affectedDependencyIds: [],
        result: { state: "applied", commandId: UUID_1, affectedTargets: [{ family: "run", runId: UUID_2 }] } });
    });
    const parse = vi.spyOn(NativeCommandAuditSchema, "parse");
    try {
      for (let pass = 0; pass < 2; pass += 1) {
        parse.mockClear();
        const report = inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100 });
        assert.equal(report.authority.state, "healthy");
        const reads = parse.mock.calls.filter(([value]) => value !== null && typeof value === "object" && "auditId" in value && value.auditId === UUID_3);
        assert.equal(reads.length, 1, "audits must be validated once within each pinned inspection");
      }
    } finally { parse.mockRestore(); }
  });

  it("terminates the parked readiness worker once it has sat idle", async () => {
    const f = await fixture();
    vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
    try {
      const parked: Worker[] = [];
      // eslint-disable-next-line @typescript-eslint/unbound-method -- the spy calls the original unref with the worker as receiver.
      const unref = Worker.prototype.unref;
      vi.spyOn(Worker.prototype, "unref").mockImplementation(function park(this: Worker) { parked.push(this); unref.call(this); });
      const terminate = vi.spyOn(Worker.prototype, "terminate");
      const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT);
      assert.equal(observation.state, "healthy", observation.summary);
      const worker = parked.at(-1);
      assert.ok(worker, "the readiness worker was not parked");
      assert.equal(terminate.mock.contexts.includes(worker), false);
      await vi.advanceTimersByTimeAsync(IDLE_DOCTOR_WORKER_MS);
      assert.equal(terminate.mock.contexts.includes(worker), true);
    } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
  });

  it("skips the row-schema scan for an image with the owner's matching digest", async () => {
    const f = await fixture();
    const startupProof = ownerProof(f);
    hooks.rowScans = 0;
    const report = inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100, startupProof });
    assert.equal(report.authority.state, "healthy");
    assert.equal(hooks.rowScans, 0);
    hooks.offThread = () => {
      const request = lastRequest();
      assert.equal(headerFreeDigest(readFileSync(request.path)), startupProof.digest);
      return Promise.resolve({ kind: "result", evidence: inspectReadinessSnapshot(request) });
    };
    const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(CONTEXT);
    assert.equal(observation.state, "healthy", observation.summary);
    assert.deepEqual(lastRequest().startupProof, startupProof);
    assert.equal(hooks.rowScans, 0, "the owner image written by the backup child should reproduce the owner's startup digest");
  });

  it.each(["cold", "warm"] as const)("reuses verified rows after a committed command changes the startup image on a %s worker", async worker => {
    const f = await fixture();
    const startupProof = ownerProof(f);
    const workerReports: ReturnType<typeof inspectReadinessSnapshot>[] = [];
    hooks.offThread = async () => {
      const evidence = inspectReadinessSnapshot(lastRequest());
      workerReports.push(evidence);
      return { kind: "result", evidence };
    };
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    if (worker === "warm") {
      const initial = await runner.run(CONTEXT);
      assert.equal(initial.state, "healthy", initial.summary);
    }

    f.database.authority.commands.insert(COMMAND_FIXTURES[0]);
    const owned = writeOwnerImage(f);
    assert.ok(owned.image);
    assert.notEqual(headerFreeDigest(readFileSync(owned.path)), startupProof.digest);
    hooks.rowScans = 0;

    const observation = await runner.run(CONTEXT);

    assert.equal(observation.state, "healthy", observation.summary);
    assert.equal(hooks.rowScans, 0, "a normal commit should not require revalidating every stored row");
    const complete = inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100 });
    assert.deepEqual(workerReports.at(-1)?.authority, complete.authority);
    hooks.referenceScans = 0;
    const repeated = await runner.run(CONTEXT);
    assert.equal(repeated.state, "healthy", repeated.summary);
    assert.equal(hooks.referenceScans, 0, "an exact accepted image should reuse the prior native inspection");
    assert.deepEqual(workerReports.at(-1)?.authority, complete.authority);
  });

  it.each(["a mismatching digest", "no digest proof"] as const)("runs the full row-schema scan for an image with %s", async state => {
    const f = await fixture();
    const proof = ownerProof(f);
    const startupProof = state === "no digest proof" ? undefined : { ...proof, digest: "0".repeat(64) };
    hooks.rowScans = 0;
    const report = inspectReadinessSnapshot({ path: f.options.authorityPath, busyTimeoutMs: 100, startupProof });
    assert.equal(report.authority.state, "healthy");
    assert.equal(hooks.rowScans, 1);
  });

  it("checks settings activation and a new Start plan, then refuses an unlogged reference", async () => {
    const f = await fixture();
    ownerProof(f);
    hooks.offThread = async () => ({ kind: "result", evidence: inspectReadinessSnapshot(lastRequest()) });
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    const initialized = f.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const healthy = await runner.run(CONTEXT);
    assert.equal(healthy.state, "healthy", healthy.summary);

    f.database.withAuthorityTransaction(({ configSnapshots, runtimeConfig }) => {
      configSnapshots.insert({ ...CONFIG_SNAPSHOT, configSnapshotId: UUID_3, capturedAt: LATER });
      runtimeConfig.activate({
        settingsRevision: initialized.settingsRevision, settingsFingerprint: initialized.settingsFingerprint,
        configSnapshotId: UUID_3, configFingerprint: CONFIG_SNAPSHOT.fingerprint, activatedAt: LATER,
      });
    });
    hooks.rowScans = 0;
    const activated = await runner.run(CONTEXT);
    assert.equal(activated.state, "healthy", activated.summary);
    assert.equal(hooks.rowScans, 0, `settings activation made ${hooks.rowScans} complete row scans`);

    f.database.authority.startPlans.create(START_PLAN);
    hooks.referenceScans = 0;
    hooks.spanReads = 0;
    const planned = await runner.run(CONTEXT);
    assert.equal(planned.state, "healthy", planned.summary);
    assert.equal(hooks.referenceScans, 0, `Start planning made ${hooks.referenceScans} complete reference scans`);
    assert.equal(hooks.spanReads, 0);

    preserveAuthority(f);
    const preserved = await runner.run(CONTEXT);
    assert.equal(preserved.state, "healthy", preserved.summary);
    assert.equal(hooks.spanReads, 1);

    using raw = new DatabaseSync(f.options.authorityPath, { timeout: 1_000 });
    raw.exec("BEGIN IMMEDIATE");
    const cursor = raw.prepare("SELECT seq FROM sqlite_sequence WHERE name='authority_changes'").get()?.seq;
    assert.ok(typeof cursor === "number");
    raw.prepare("INSERT INTO run_references(run_id,table_name,row_key) VALUES(?, 'commands', ?)").run(UUID_1, JSON.stringify([UUID_2]));
    raw.prepare("DELETE FROM authority_changes WHERE seq>?").run(cursor);
    raw.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='authority_changes'").run(cursor);
    raw.exec("COMMIT");
    const refused = await runner.run(CONTEXT);
    assert.equal(refused.state, "unhealthy");
    assert.match(refused.summary, /authority database is degraded/u);
    assert.equal(hooks.referenceScans, 1, `unlogged reference resulted in ${hooks.referenceScans} complete reference scans`);
  });

  it.each(["indexed row", "span input"] as const)("validates a changed projection and refuses a malformed %s", async damage => {
    const f = await fixture();
    f.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const { enqueuedAt, buildId: _buildId, ...identity } = QUEUED_RUN.envelope;
    f.database.authority.runs.enqueue(QUEUED_RUN);
    createTimelineEmitter({ repository: f.database.authority.timelineEvents, clock: systemClock }).emit({
      ...identity, t: "run.queued", kind: "run", ts: enqueuedAt, spanPath: identity.traceId, actorId: "local-operator", title: "Readiness search fixture",
    });
    f.database.dashboard.rebuildRunSearchIndex({ restart: true, limit: 10 });
    hooks.offThread = async () => ({ kind: "result", evidence: inspectReadinessSnapshot(lastRequest()) });
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    const initial = await runner.run(CONTEXT);
    assert.equal(initial.state, "healthy", initial.summary);

    using raw = new DatabaseSync(f.options.authorityPath, { timeout: 1_000 });
    assert.equal(raw.prepare("UPDATE run_search SET updated_at=? WHERE run_id=?").run(LATER, identity.runId).changes, 1);
    hooks.rowScans = 0;
    hooks.referenceScans = 0;
    hooks.spanReads = 0;
    const refreshed = await runner.run(CONTEXT);
    assert.equal(refreshed.state, "healthy", refreshed.summary);
    assert.equal(hooks.rowScans, 0);
    assert.equal(hooks.referenceScans, 1);
    assert.equal(hooks.spanReads, 0);

    if (damage === "indexed row") assert.equal(raw.prepare("UPDATE run_search SET state='invalid' WHERE run_id=?").run(identity.runId).changes, 1);
    else assert.equal(f.database.authority.runs.enqueue(runRecordOf({ seed: 12 })).state, "inserted");
    const refused = await runner.run(CONTEXT);
    assert.equal(refused.state, "unhealthy");
    assert.equal(hooks.spanReads, 1);
    assert.match(refused.summary, damage === "indexed row" ? /authority database is degraded/u : /span authority is degraded/u);
  });

  it.each(["logged", "unlogged"] as const)("validates a committed command and audit without a full row scan, then refuses a %s malformed audit", async mode => {
    const f = await fixture();
    ownerProof(f);
    hooks.offThread = async () => ({ kind: "result", evidence: inspectReadinessSnapshot(lastRequest()) });
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    const initial = await runner.run(CONTEXT);
    assert.equal(initial.state, "healthy", initial.summary);

    const request = COMMAND_FIXTURES[0];
    f.database.withAuthorityTransaction(({ commands, commandAudits }) => {
      commands.insert(request);
      commandAudits.insert({ auditId: UUID_3, request, completedAt: LATER, versionChanges: [], affectedDependencyIds: [],
        result: { state: "applied", commandId: UUID_1, affectedTargets: [{ family: "run", runId: UUID_2 }] } });
    });
    hooks.rowScans = 0;
    const changed = await runner.run(CONTEXT);
    assert.equal(changed.state, "healthy", changed.summary);
    assert.equal(hooks.rowScans, 0, "a logged command and its audit should be validated through their change closure");

    using raw = new DatabaseSync(f.options.authorityPath, { timeout: 1_000 });
    raw.exec("BEGIN IMMEDIATE");
    const cursor = raw.prepare("SELECT seq FROM sqlite_sequence WHERE name='authority_changes'").get()?.seq;
    assert.ok(typeof cursor === "number");
    assert.equal(raw.prepare("INSERT INTO command_audits (id, command_id, code, payload_json, created_at) VALUES (?, ?, NULL, ?, ?)")
      .run(UUID_2, UUID_1, JSON.stringify({ kind: "unknown" }), LATER).changes, 1);
    if (mode === "unlogged") {
      raw.prepare("DELETE FROM authority_changes WHERE seq>?").run(cursor);
      raw.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='authority_changes'").run(cursor);
    }
    raw.exec("COMMIT");
    hooks.rowScans = 0;
    const refused = await runner.run(CONTEXT);
    assert.equal(refused.state, "unhealthy");
    assert.match(refused.summary, /authority database is degraded/u);
    assert.equal(hooks.rowScans, mode === "logged" ? 0 : 1, "only an unlogged change takes the full row scan");
  });

  it.each(["logged", "unlogged"] as const)("refuses a %s malformed command after a healthy pass and succeeds after repair", async mode => {
    const f = await fixture();
    const startupProof = ownerProof(f);
    f.database.authority.commands.insert(COMMAND_FIXTURES[0]);
    hooks.offThread = run => {
      const request = lastRequest();
      assert.deepEqual(request.startupProof, startupProof);
      assert.notEqual(headerFreeDigest(readFileSync(request.path)), startupProof.digest);
      return run();
    };
    const runner = new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    const healthy = await runner.run(CONTEXT);
    assert.equal(healthy.state, "healthy", healthy.summary);

    const raw = new DatabaseSync(f.options.authorityPath, { timeout: 1_000 });
    try {
      const original = raw.prepare("SELECT request_json FROM commands WHERE id=?").get(UUID_1)?.request_json;
      assert.ok(typeof original === "string");
      raw.exec("BEGIN IMMEDIATE");
      const cursor = raw.prepare("SELECT seq FROM sqlite_sequence WHERE name='authority_changes'").get()?.seq;
      assert.ok(typeof cursor === "number");
      raw.prepare("UPDATE commands SET request_json=? WHERE id=?").run(JSON.stringify({ family: "start" }), UUID_1);
      if (mode === "unlogged") {
        raw.prepare("DELETE FROM authority_changes WHERE seq>?").run(cursor);
        raw.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='authority_changes'").run(cursor);
      }
      raw.exec("COMMIT");
      const refused = await runner.run(CONTEXT);
      assert.equal(refused.state, "unhealthy");
      assert.match(refused.summary, /authority database is degraded/u);
      raw.prepare("UPDATE commands SET request_json=? WHERE id=?").run(original, UUID_1);
    } finally { raw.close(); }

    const repaired = await runner.run(CONTEXT);
    assert.equal(repaired.state, "healthy", repaired.summary);
  });
});
