import { OcrReviewRefusedError } from "../../../../src/backend/processing/ocr/review-authority.js";
import { OcrReviewRecordSchema } from "../../../../src/models/ocr/review-record.js";
import { OcrApprovedSnapshotSchema } from "../../../../src/models/ocr/review.js";
import { createApprovedOcrRecordReader } from "../../../../src/backend/runs/lifecycle/approved-ocr-records.js";
import type { SpanEmitter } from "../../../../src/backend/logs/span-emitter.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { TestClock } from "../../../../src/rules/time/clock.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createDeterministicContactPersistence } from "../../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { UCPATH_CONTACT_DISPLAYED_NAME, UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { SearchPersonOrgOutputSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { EmergencyContactMemberInputSchema } from "../../../../src/models/workflows/emergency-contact-member/input.js";
import { approvedEmergencyContact, contactEffect } from "../../../../src/rules/ucpath/emergency-contact.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { composeWorkflowModule, compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineWorkflowStore } from "../../../../src/workflow-kit/task-registry.js";
import { readEmergencyContactResultTask } from "../../../../src/workflows/emergency-contact/tasks/read-result.js";
import { emergencyContactMemberWorkflow } from "../../../../src/workflows/emergency-contact-member/workflow.js";
import fixture from "../../fixtures/ui/ucpath/emergency-contact.fixture.json" with { type: "json" };
import { createBoundProfileFixture, type BoundProfileStorageFixture } from "../admission-fixture.js";
import { correctOcrField } from "../../fixtures/ocr/source-pages.js";
import { registerBoundFixtureWorker, registerBoundProfile, unregisterBoundProfile } from "../synthetic-database-admission.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { createOcrReviewWorld, type OcrFixtureStartSteps } from "./ocr-review-world.js";
import { healthyCrmDriver, sessionFactoryHarness } from "../phase1f-executor-harness.js";
import { onbaseModule } from "../registered-workflows.js";
import { onbaseFilingFixture } from "./onbase-filing-fixture.js";
export const contactSaveMember = compileWorkflow(emergencyContactMemberWorkflow);
const heldFilingMember = compileWorkflow({ ...emergencyContactMemberWorkflow, version: 1,
  steps: emergencyContactMemberWorkflow.steps.map(([group, entries]) => [group, entries.map(entry =>
    entry.kind === "delegate" && entry.id === "onbase-filing"
      ? { ...entry, join: "all", policy: { onChildFailed: "block-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "hidden-unless-failed" } } : entry)]),
  result: { ...emergencyContactMemberWorkflow.result, references: emergencyContactMemberWorkflow.result.references.filter(entry => entry.id !== "onbase-filing") } });
bindWorkflowDelegationTargets([heldFilingMember.descriptor, onbaseModule.descriptor]);
const facts = ["Example, Avery", "Example, Blake"].map((employeeName, index) => ({ employeeName, contactName: `Original Contact ${String(index)}`, correctedContactName: `Released Contact ${String(index)}` }));
const SqliteTableSchema = z.object({ name: z.string(), sql: z.string().nullable() });
const SqliteColumnSchema = z.object({ name: z.string(), type: z.string() });
type RetryOptions = Readonly<{ memberDefinition?: typeof contactSaveMember; dryRun?: boolean; failures?: number; /** OnBase session opens that fail while the template is built: the first saved person then waits on a failed filing. */ filingFailures?: number; failApprovedRecordOnce?: boolean; onFencedSave?: () => void; secondMemberAlreadyPresent?: boolean; rosterSheets?: "conflicting" }>;
const MemberStageSeedSchema = z.strictObject({
  ticks: z.number(), approvedReadFailed: z.boolean(), failuresRemaining: z.number(), failAfterSave: z.boolean(),
  snapshotReads: z.number(), recordReads: z.number(), wall: z.string(), monotonic: z.number(), mintedIds: z.int().nonnegative(),
  contacts: z.array(z.strictObject({ emplId: z.string(), persisted: UcpathContactPageSnapshotSchema,
    submissions: z.array(UcpathContactPageSnapshotSchema) })),
});
export const MemberStageTemplateSchema = z.strictObject({
  workspace: z.string(), profileId: z.string(), dbRelative: z.string(), seed: MemberStageSeedSchema,
});
type MemberStageSeed = z.infer<typeof MemberStageSeedSchema>;
type MemberStageTemplate = z.infer<typeof MemberStageTemplateSchema>;
type ProfileLocation = Pick<MemberStageTemplate, "workspace" | "profileId" | "dbRelative">;
function profileLocation(profile: BoundProfileStorageFixture): ProfileLocation {
  const { workspace, path, admission } = profile;
  const dbRelative = relative(workspace, path);
  assert.equal(dbRelative.startsWith(".."), false);
  return { workspace, profileId: admission.profileBinding.profileId, dbRelative };
}
function quoteIdent(name: string) {
  return `"${name.replaceAll("\"", "\"\"")}"`;
}
function replaceBytes(bytes: Buffer, from: string, to: string) {
  const needle = Buffer.from(from), next = Buffer.from(to), chunks: Buffer[] = [];
  let start = 0, index = bytes.indexOf(needle);
  if (index === -1) return bytes;
  while (index !== -1) {
    chunks.push(bytes.subarray(start, index), next);
    start = index + needle.length;
    index = bytes.indexOf(needle, start);
  }
  chunks.push(bytes.subarray(start));
  return Buffer.concat(chunks);
}
// shortcut: prefix rewrite of text files plus sqlite text, upgrade if a copied profile stores this path in a blob or fingerprint
function retargetWorkspace(root: string, from: string, to: string, dbRelative: string) {
  const databasePath = join(root, dbRelative);
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop(); assert.ok(current);
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && path !== databasePath && !path.endsWith("-wal") && !path.endsWith("-shm")) {
        const bytes = readFileSync(path), replaced = replaceBytes(bytes, from, to);
        if (replaced !== bytes) writeFileSync(path, replaced);
      }
    }
  }
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("BEGIN");
    for (const table of database.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => SqliteTableSchema.parse(row))) {
      if (table.sql?.includes("VIRTUAL") === true) continue;
      for (const column of database.prepare(`PRAGMA table_info(${quoteIdent(table.name)})`).all().map(row => SqliteColumnSchema.parse(row))) {
        const affinity = column.type.toUpperCase();
        if (affinity.includes("INT") || affinity.includes("REAL") || affinity.includes("FLOA") || affinity.includes("DOUB") || affinity.includes("BLOB")) continue;
        if (database.prepare(`SELECT 1 AS hit FROM ${quoteIdent(table.name)} WHERE instr(${quoteIdent(column.name)}, ?) > 0 LIMIT 1`).get(from) === undefined) continue;
        database.prepare(`UPDATE ${quoteIdent(table.name)} SET ${quoteIdent(column.name)} = replace(${quoteIdent(column.name)}, ?, ?) WHERE instr(${quoteIdent(column.name)}, ?) > 0`).run(from, to, from);
      }
    }
    database.exec("COMMIT");
  } finally { database.close(); }
}

function resetProcessLocks(workspace: string) {
  const locks = join(workspace, rebuildRuntimeIsolation.processLockRoot);
  rmSync(locks, { recursive: true, force: true });
  mkdirSync(locks, { recursive: true, mode: 0o700 });
}

async function copyWorkspace(template: ProfileLocation): Promise<BoundProfileStorageFixture> {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-ec-copy-")));
  let lifetime: Awaited<ReturnType<typeof RuntimeLifetimeLock.acquire>> | undefined;
  let machine: ReturnType<typeof acquireEntrypointAdmission> | undefined;
  let admission: ReturnType<ReturnType<typeof acquireEntrypointAdmission>["profiles"]["admitProfile"]> | undefined;
  let registered = false;
  try {
    cpSync(template.workspace, workspace, { recursive: true });
    resetProcessLocks(workspace);
    retargetWorkspace(workspace, template.workspace, workspace, template.dbRelative);
    lifetime = await RuntimeLifetimeLock.acquire(0);
    machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    admission = machine.profiles.admitProfile(template.profileId);
    assert.equal(join(admission.stateRoot, "state.db"), join(workspace, template.dbRelative));
    registerBoundProfile(admission, machine);
    registered = true;
  } catch (error) {
    const failures = [error];
    if (registered && admission !== undefined) try { unregisterBoundProfile(admission); } catch (cleanup) { failures.push(cleanup); }
    if (admission !== undefined) try { admission.release(); } catch (cleanup) { failures.push(cleanup); }
    if (machine !== undefined) try { machine.release(); } catch (cleanup) { failures.push(cleanup); }
    if (lifetime !== undefined) try { await lifetime.close(); } catch (cleanup) { failures.push(cleanup); }
    try { rmSync(workspace, { recursive: true, force: true }); } catch (cleanup) { failures.push(cleanup); }
    throw failures.length === 1 ? error : new AggregateError(failures, "copied profile admission failed");
  }
  assert.ok(lifetime !== undefined && machine !== undefined && admission !== undefined);
  const openedLifetime = lifetime, openedMachine = machine, openedAdmission = admission;
  let closed = false;
  return { workspace, get machine() { return openedMachine; }, get admission() { return openedAdmission; }, stateRoot: openedAdmission.stateRoot, path: join(openedAdmission.stateRoot, "state.db"),
    async close() {
      if (closed) return;
      closed = true;
      unregisterBoundProfile(openedAdmission); openedAdmission.release(); openedMachine.release(); await openedLifetime.close();
      rmSync(workspace, { recursive: true, force: true });
    } };
}

function adoptWorkers(database: AuthorityDatabase, path: string, clock: TestClock) {
  const workflows = new Set<string>();
  const walk = (run: RunRecord) => {
    workflows.add(run.envelope.workflow);
    for (const child of database.authority.runs.listChildren(run.envelope.runId)) walk(child);
  };
  for (const root of database.authority.runs.listByWorkflow("emergency-contact")) walk(root);
  for (const workflow of workflows) {
    for (const slot of database.authority.workerSlots.active(workflow)) {
      registerBoundFixtureWorker({ database, path, workerId: slot.workerId, clock });
    }
  }
}
function templateKey(options: RetryOptions) {
  return JSON.stringify({ descriptor: options.memberDefinition?.descriptor.contractFingerprint, dryRun: options.dryRun === true, failures: options.failures ?? 1, filingFailures: options.filingFailures ?? 0, failApprovedRecordOnce: options.failApprovedRecordOnce === true, secondMemberAlreadyPresent: options.secondMemberAlreadyPresent === true, rosterSheets: options.rosterSheets });
}

type OcrFixture = Awaited<ReturnType<ReturnType<typeof createOcrReviewWorld>["fixture"]>>;
function approveFixtureRecords(f: OcrFixture, supplyNamesInReview: boolean) {
  for (const [index, fact] of facts.entries()) {
    const command = f.command("correct-ocr-record", index + 1, index);
    const payload = { ...command.payload, assertedEid: String(10800000 + index) };
    if (supplyNamesInReview) {
      assert.ok(payload.fields);
      const extraction = { ...f.reading.extraction, record: payload.fields };
      const named = { ...extraction, record: correctOcrField(extraction, "employee.name", fact.employeeName) };
      payload.fields = correctOcrField(named, "contact.name", fact.correctedContactName);
    }
    assert.equal(f.canonical.kernel.execute({ ...command, payload }).state, "applied");
  }
  assert.equal(f.canonical.kernel.execute(f.approval()).state, "applied");
}

export function createEmergencyContactRetryWorld() {
  const world = createOcrReviewWorld();
  let startProfile: ProfileLocation | undefined;
  const starts = createOcrReviewWorld(async () => {
    assert.ok(startProfile);
    return copyWorkspace(startProfile);
  });
  const templates = new Map<string, MemberStageTemplate>();
  const adopted: (() => Promise<void>)[] = [];
  function pieces(options: RetryOptions, filing: Awaited<ReturnType<typeof onbaseFilingFixture>>, seed?: MemberStageSeed) {
    const control = { failuresRemaining: seed?.failuresRemaining ?? options.failures ?? 1, unknownAfterSave: false, failAfterSave: seed?.failAfterSave ?? options.secondMemberAlreadyPresent === true, failAccounting: false, changeApprovedSnapshot: false, snapshotReads: seed?.snapshotReads ?? 0, changeApprovedRecord: false, recordReads: seed?.recordReads ?? 0 };
    const hooks: { onSpan?: (event: Parameters<SpanEmitter["emit"]>[0]) => void; onTransactionSettled?: () => void } = {};
    let ticks = seed?.ticks ?? Date.parse(fixture.page.observedAt);
    const now = () => new Date(++ticks).toISOString();
    const persistence = new Map<string, ReturnType<typeof createDeterministicContactPersistence>>();
    for (const contact of seed?.contacts ?? []) {
      const backend = createDeterministicContactPersistence(contact.persisted, now);
      for (const submission of contact.submissions) backend.submissions.push(UcpathContactPageSnapshotSchema.parse(submission));
      persistence.set(contact.emplId, backend);
    }
    const clock: { current?: TestClock } = {};
    const sessions = sessionFactoryHarness({ onbase: filing.session(() => { assert.ok(clock.current); return clock.current; }), ucpath: (): ReturnType<typeof createDeterministicUcpathPersonOrgDriver> => {
      const base = createDeterministicUcpathPersonOrgDriver();
      let activeEid: string | undefined;
      let active: ReturnType<typeof createDeterministicUcpathPersonOrgDriver> | undefined;
      function forSubject(input: { emplId: string; expectedName: string }) {
        if (active !== undefined && activeEid === input.emplId) return active;
        activeEid = input.emplId;
        let backend = persistence.get(input.emplId);
        if (backend === undefined) {
          backend = createDeterministicContactPersistence(UcpathContactPageSnapshotSchema.parse({ ...fixture.page, displayedEid: input.emplId, displayedName: input.expectedName }), now);
          persistence.set(input.emplId, backend);
        }
        const session = backend.session();
        active = createDeterministicUcpathPersonOrgDriver(undefined, undefined, session.port, session.save);
        return active;
      }
      return { ...base,
        async searchPersonOrg(input) {
          assert.equal(input.kind, "by-name"); assert.ok("name" in input);
          const index = facts.findIndex(fact => fact.employeeName === input.name); assert.ok(index >= 0);
          const candidate = { emplId: String(10800000 + index), name: input.name, department: "Housing Dining Hospitality", jobTitle: "Fixture employee", employeeStatus: "active", hdh: true,
            hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
          return SearchPersonOrgOutputSchema.parse({ results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] } });
        },
        readEmergencyContacts: input => forSubject(input).readEmergencyContacts(input),
        async stageEmergencyContact(input, plan) {
          if (input.emplId === "10800001" && control.failuresRemaining > 0) {
            control.failuresRemaining -= 1;
            throw new Error("fixture-second-member-prepare-refused");
          }
          return forSubject(input).stageEmergencyContact(input, plan);
        },
        async saveEmergencyContact(input, capability) {
          options.onFencedSave?.();
          const result = await forSubject(input).saveEmergencyContact(input, capability);
          if (control.unknownAfterSave) throw new Error("fixture-save-response-lost");
          return result;
        },
        read: id => id === UCPATH_CONTACT_DISPLAYED_NAME && active !== undefined ? active.read(id) : base.read(id),
      };
    }, crm: () => ({ ...healthyCrmDriver(), async searchOnboardingRecords() { return []; } }) });
    const member = composeWorkflowModule(options.memberDefinition ?? ((options.filingFailures ?? 0) > 0 ? heldFilingMember : contactSaveMember), taskStoreRegistry.stores);
    let approvedReadFailed = seed?.approvedReadFailed === true;
    const approvedReader = (context: Parameters<typeof createApprovedOcrRecordReader>[0]): ReturnType<typeof createApprovedOcrRecordReader> => {
      const reader = createApprovedOcrRecordReader(context);
      return { ...reader, readRecord: query => {
        const record = reader.readRecord(query);
        control.recordReads += 1;
        if (options.failApprovedRecordOnce === true && !approvedReadFailed && record.assertedEid === "10800001") {
          approvedReadFailed = true;
          throw new OcrReviewRefusedError();
        }
        return control.changeApprovedRecord ? OcrReviewRecordSchema.parse({ ...record, assertedEid: "10800002" }) : record;
      }, readSnapshot: approval => {
        const snapshot = reader.readSnapshot(approval);
        control.snapshotReads += 1;
        return control.changeApprovedSnapshot ? OcrApprovedSnapshotSchema.parse({ ...snapshot,
          selectedRecordIds: snapshot.selectedRecordIds.slice(0, 1), records: snapshot.records.slice(0, 1) }) : snapshot;
      } };
    };
    const accountingStore = defineWorkflowStore("emergency-contact", { readResult: defineTask(readEmergencyContactResultTask.contract, {
      sessions: [], async run(args) {
        if (control.failAccounting) return args.ctx.fail("OCR_REVIEW_REFUSED", "Synthetic parent accounting failure.");
        return readEmergencyContactResultTask.impl.run(args);
      },
    }) });
    return { control, hooks, persistence, sessions, approvedReader, accountingStore, member, now, tickCount: () => ticks, approvedReadFailed: () => approvedReadFailed, filing, clock };
  }
  async function build(options: RetryOptions, startSteps?: OcrFixtureStartSteps, dryRun = false) {
    const live = pieces({ ...options, onFencedSave: undefined }, await onbaseFilingFixture());
    live.filing.next.unavailable = options.filingFailures ?? 0;
    const ids = sequentialIdFactory("b");
    const f = await (startSteps === undefined ? world : starts).fixture({ ids, coordinator: true, member: live.member, approvedStore: live.accountingStore, documentBytes: live.filing.bytes,
      dryRun, rosterSheets: options.rosterSheets,
      // Omission cases supply identities at review while retaining the source-page evidence for Queue.
      ...(startSteps === undefined ? { reviewedPages: facts } : { startSteps }),
      onHarness: ({ authority }) => {
        live.clock.current = authority.clock;
        if (startSteps !== undefined) assert.deepEqual(authority.database.authority.runs.listByWorkflow("emergency-contact"), []);
      },
      approvedReader: live.approvedReader, onSpan: event => live.hooks.onSpan?.(event),
      onTransactionSettled: run => {
        live.hooks.onTransactionSettled?.();
        if (live.control.failAfterSave && (options.secondMemberAlreadyPresent !== true
          || EmergencyContactMemberInputSchema.parse(run.input.parsed.value).record.assertedEid === "10800001")) {
          live.control.failAfterSave = false; throw new Error("fixture-local-failure-after-transaction-settlement");
        }
    }, record: true, release: true, pageCount: 2, operatorEvidence: true, sessions: live.sessions, screenshotCapture: { capture: async context => { assert.equal(context.screenshot.state, "available"); } } });
    assert.equal(live.persistence.size, 0);
    approveFixtureRecords(f, startSteps !== undefined);
    if (startSteps !== undefined) return { ...f, live, mintedIds: ids.minted().length };
    if (options.secondMemberAlreadyPresent) {
      const review = f.database.authority.ocrReviews.latest(f.run.envelope.runId); assert.ok(review);
      const record = review.records.find(record => record.assertedEid === "10800001"); assert.ok(record);
      const input = approvedEmergencyContact(record), desired = contactEffect(input);
      const rows = UcpathContactPageSnapshotSchema.parse(fixture.page).rows;
      rows[0] = { ...rows[0], primary: false };
      rows[1] = { rowIndex: 1, name: desired.name, relationship: desired.relationship, primary: true, phone: desired.phone ?? "",
        sameAddressAsEmployee: false, address: desired.address.kind === "explicit" ? { ...desired.address.fields, country: "United States" } : null };
      live.persistence.set(input.emplId, createDeterministicContactPersistence(UcpathContactPageSnapshotSchema.parse({ ...fixture.page,
        displayedEid: input.emplId, displayedName: input.expectedName, rows }), live.now));
    }
    const interrupted = await f.canonical.execute(f.parentRun, new AbortController().signal);
    assert.equal(interrupted.run?.lifecycle.state, "queued", "a terminal failed sibling requeues the allow-partial parent");
    // A saved member waits on its OnBase filing child; settle every member before the template is captured.
    const memberActive = () => f.database.authority.runs.listChildren(f.parentRun.envelope.runId)
      .some(child => child.envelope.workflow === "emergency-contact-member" && child.lifecycle.state !== "terminal"
        && f.database.authority.dependencies.waitState(child.envelope.runId)?.state !== "blocked");
    while (memberActive()) {
      const next = await f.canonical.step(f.parentRun, new AbortController().signal);
      assert.ok(next.outcome.state === "done" || next.outcome.state === "yielded-delegation"
        || (options.filingFailures ?? 0) > 0 && next.run.envelope.workflow === "onbase" && next.outcome.state === "failed", `filing stopped: ${next.run.envelope.workflow} ${next.outcome.state}`);
    }
    return { ...f, live, mintedIds: ids.minted().length };
  }
  function present(f: Awaited<ReturnType<typeof world.fixture>>, live: ReturnType<typeof pieces>, mintedIds: () => number) {
    const current = (runId = f.parentRun.envelope.runId) => { const run = f.database.authority.runs.get(runId); assert.ok(run); return run; };
    const command = (type: "retry" | "pause" | "resume", run: RunRecord) => ({ commandId: randomUUID(), family: "run" as const,
      type, source: "run-detail" as const, requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
      target: { runId: run.envelope.runId, expectedVersion: run.version } });
    const children = () => f.database.authority.runs.listChildren(f.parentRun.envelope.runId).filter(run => run.envelope.workflow === "emergency-contact-member");
    // A member step includes its OnBase filing: the yield, the filing child and the member's re-entry.
    const step: typeof f.canonical.step = async (root, signal) => {
      const executed = await f.canonical.step(root, signal);
      if (executed.run.envelope.workflow !== "emergency-contact-member" || executed.outcome.state !== "yielded-delegation") return executed;
      const filed = await f.canonical.step(root, signal);
      assert.equal(filed.run.envelope.workflow, "onbase"); assert.equal(filed.run.envelope.parent?.runId, executed.run.envelope.runId);
      return f.canonical.step(root, signal);
    };
    const snapshot = async () => {
      const checkpoint = await capture({ ...f, live, mintedIds: mintedIds() }); templates.set(checkpoint.workspace, checkpoint); return checkpoint;
    };
    return { ...f, snapshot, raw: f.canonical, canonical: { ...f.canonical, step }, facts, persistence: live.persistence, control: live.control, hooks: live.hooks, approvedReader: live.approvedReader, current, runCommand: command, children, filing: live.filing };
  }
  async function capture(built: Awaited<ReturnType<typeof build>>): Promise<MemberStageTemplate> {
    const { workspace: source, dbRelative, profileId } = profileLocation(built.harness.authority.profile);
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-ec-template-")));
    try {
      cpSync(source, workspace, { recursive: true });
      resetProcessLocks(workspace);
      const destination = join(workspace, dbRelative);
      rmSync(destination, { force: true }); rmSync(`${destination}-wal`, { force: true }); rmSync(`${destination}-shm`, { force: true });
      const database = new DatabaseSync(built.path, { timeout: 5_000 });
      try { await backup(database, destination); } finally { database.close(); }
      retargetWorkspace(workspace, source, workspace, dbRelative);
    } catch (error) {
      try { rmSync(workspace, { recursive: true, force: true }); } catch (cleanup) { throw new AggregateError([error, cleanup], "member-stage template capture failed", { cause: cleanup }); }
      throw error;
    }
    const { live } = built;
    return { workspace, profileId, dbRelative, seed: {
      ticks: live.tickCount(), approvedReadFailed: live.approvedReadFailed(), failuresRemaining: live.control.failuresRemaining, failAfterSave: live.control.failAfterSave,
      snapshotReads: live.control.snapshotReads, recordReads: live.control.recordReads, wall: built.clock.now().toISOString(), monotonic: built.clock.monotonicMs(), mintedIds: built.mintedIds,
      contacts: [...live.persistence.entries()].map(([emplId, backend]) => ({ emplId, persisted: backend.snapshot(), submissions: backend.submissions.map(submission => UcpathContactPageSnapshotSchema.parse(submission)) })),
    } };
  }
  async function reopen(template: MemberStageTemplate, options: RetryOptions) {
    const profile = await copyWorkspace(template);
    const adoptedWorld = createOcrReviewWorld(async () => profile);
    const close = () => adoptedWorld.cleanup();
    adopted.push(close);
    try {
      const live = pieces(options, await onbaseFilingFixture(), template.seed);
      const ids = sequentialIdFactory("b");
      for (let index = 0; index < template.seed.mintedIds; index += 1) ids.uuid();
      const f = await adoptedWorld.fixture({ ids, adoptExisting: true, coordinator: true, member: live.member, approvedStore: live.accountingStore,
        onHarness: harness => { live.clock.current = harness.authority.clock; },
        approvedReader: live.approvedReader, onSpan: event => live.hooks.onSpan?.(event),
        onTransactionSettled: run => {
          live.hooks.onTransactionSettled?.();
          if (live.control.failAfterSave && (options.secondMemberAlreadyPresent !== true
            || EmergencyContactMemberInputSchema.parse(run.input.parsed.value).record.assertedEid === "10800001")) {
            live.control.failAfterSave = false; throw new Error("fixture-local-failure-after-transaction-settlement");
          }
        }, record: true, release: true, pageCount: 2, reviewedPages: facts, operatorEvidence: true, sessions: live.sessions, screenshotCapture: { capture: async context => { assert.equal(context.screenshot.state, "available"); } } });
      f.clock.setWall(new Date(template.seed.wall));
      f.clock.advanceMonotonic(template.seed.monotonic - f.clock.monotonicMs());
      adoptWorkers(f.database, f.path, f.clock);
      return present(f, live, () => ids.minted().length);
    } catch (error) {
      const index = adopted.lastIndexOf(close);
      if (index >= 0) adopted.splice(index, 1);
      const failures = [error];
      try { await close(); } catch (cleanup) { failures.push(cleanup); }
      try { await profile.close(); } catch (cleanup) { failures.push(cleanup); }
      throw failures.length === 1 ? error : new AggregateError(failures, "copied member-stage reopen failed");
    }
  }
  const releaseTemplates = () => {
    for (const template of templates.values()) rmSync(template.workspace, { recursive: true, force: true });
    templates.clear();
    if (startProfile !== undefined) rmSync(startProfile.workspace, { recursive: true, force: true });
    startProfile = undefined;
  };
  async function prepareTemplate(options: RetryOptions): Promise<MemberStageTemplate> {
    const key = templateKey(options);
    const existing = templates.get(key);
    if (existing !== undefined) return existing;
    const template = await capture(await build(options, undefined, options.dryRun));
    templates.set(key, template);
    return template;
  }
  process.on("exit", releaseTemplates);
  return { prepareTemplate, reopenTemplate: reopen, releaseTemplates, async prepareStartProfile() {
    const profile = await createBoundProfileFixture();
    const location = profileLocation(profile);
    await profile.closeController();
    startProfile = location;
  }, async startWithSteps(startSteps: OcrFixtureStartSteps,
    { dryRun = false, failApprovedRecordOnce = false } = {}) {
    const { live, ...started } = await build({ failures: 0, failApprovedRecordOnce }, startSteps, dryRun);
    return present(started, live, () => started.mintedIds);
  }, async startAfterMemberFailure() {
    const { live, ...started } = await build({ failures: 1 });
    return present(started, live, () => started.mintedIds);
  }, async releaseSources() {
    releaseTemplates();
    await world.cleanup();
  }, cleanup: async () => {
    const failures: unknown[] = [];
    try { await world.cleanup(); } catch (error) { failures.push(error); }
    try { await starts.cleanup(); } catch (error) { failures.push(error); }
    for (const close of adopted.splice(0)) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length !== 0) throw new AggregateError(failures, "executor-fixture-closure-unproved");
  }, async fixture(options: RetryOptions = {}) {
    return reopen(await prepareTemplate(options), options);
  } };
}
