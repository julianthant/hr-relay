import { z } from "zod";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { TestClock } from "../../../../src/rules/time/clock.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { AdmittedRecord } from "../../../../src/models/ocr/extraction.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { createDeterministicContactPersistence } from "../../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { EmergencyContactMemberInputSchema } from "../../../../src/models/workflows/emergency-contact-member/input.js";
import { approvedEmergencyContact, contactEffect } from "../../../../src/rules/ucpath/emergency-contact.js";
import fixture from "../../fixtures/ui/ucpath/emergency-contact.fixture.json" with { type: "json" };
import { createBoundProfileFixture } from "../admission-fixture.js";
import { correctOcrField } from "../../fixtures/ocr/source-pages.js";
import { registerBoundFixtureWorker } from "../synthetic-database-admission.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { createOcrReviewWorld, type OcrFixtureStartSteps } from "./ocr-review-world.js";
import { onbaseFilingFixture } from "./onbase-filing-fixture.js";
import { copyWorkspace, profileLocation, resetProcessLocks, retargetFiles, type MemberStageTemplate, type ProfileLocation } from "./emergency-contact-retry-workspace.js";
import { facts, pieces, type RetryOptions } from "./emergency-contact-retry-sessions.js";

export { contactSaveMember } from "./emergency-contact-retry-sessions.js";
export { MemberStageTemplateSchema } from "./emergency-contact-retry-workspace.js";

const SqliteTableSchema = z.object({ name: z.string(), sql: z.string().nullable() });
const SqliteColumnSchema = z.object({ name: z.string(), type: z.string() });
function quoteIdent(name: string) {
  return `"${name.replaceAll("\"", "\"\"")}"`;
}
function retargetTable(database: DatabaseSync, table: { name: string }, from: string, to: string) {
  for (const column of database.prepare(`PRAGMA table_info(${quoteIdent(table.name)})`).all().map(row => SqliteColumnSchema.parse(row))) {
    const affinity = column.type.toUpperCase();
    if (affinity.includes("INT") || affinity.includes("REAL") || affinity.includes("FLOA") || affinity.includes("DOUB") || affinity.includes("BLOB")) continue;
    if (database.prepare(`SELECT 1 AS hit FROM ${quoteIdent(table.name)} WHERE instr(${quoteIdent(column.name)}, ?) > 0 LIMIT 1`).get(from) === undefined) continue;
    database.prepare(`UPDATE ${quoteIdent(table.name)} SET ${quoteIdent(column.name)} = replace(${quoteIdent(column.name)}, ?, ?) WHERE instr(${quoteIdent(column.name)}, ?) > 0`).run(from, to, from);
  }
}
function retargetWorkspace(root: string, from: string, to: string, dbRelative: string) {
  const databasePath = join(root, dbRelative);
  retargetFiles(root, databasePath, from, to);
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("BEGIN");
    for (const table of database.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => SqliteTableSchema.parse(row))) {
      if (table.sql?.includes("VIRTUAL") === true) continue;
      retargetTable(database, table, from, to);
    }
    database.exec("COMMIT");
  } finally { database.close(); }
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
function approveFixtureRecords(f: OcrFixture, supplyNamesInReview: boolean, pages: typeof facts) {
  for (const [index, fact] of pages.entries()) {
    const command = f.command("correct-ocr-record", index + 1, index);
    const payload: Omit<typeof command.payload, "assertedEid" | "fields"> & { assertedEid: string; fields?: AdmittedRecord } = {
      ...command.payload, assertedEid: String(10800000 + facts.indexOf(fact)),
    };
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

type RetryWorld = {
  world: ReturnType<typeof createOcrReviewWorld>;
  starts: ReturnType<typeof createOcrReviewWorld>;
  templates: Map<string, MemberStageTemplate>;
  adopted: (() => Promise<void>)[];
};

function seedSecondMember(f: OcrFixture, live: ReturnType<typeof pieces>) {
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

function retryScenario({ failedMemberOnly, singleContact }: { failedMemberOnly?: boolean; singleContact?: boolean }): { pages: typeof facts; onbaseFiling: "skip" | "file" } {
  return failedMemberOnly ? { pages: facts.slice(1), onbaseFiling: "skip" } : { pages: singleContact ? facts.slice(0, 1) : facts, onbaseFiling: "file" };
}

async function build({ world, starts }: RetryWorld, options: RetryOptions & { failedMemberOnly?: boolean; singleContact?: boolean }, startSteps?: OcrFixtureStartSteps, dryRun = false) {
  const { pages, onbaseFiling } = retryScenario(options);
  const live = pieces({ ...options, onFencedSave: undefined }, await onbaseFilingFixture(pages.length));
  live.filing.next.unavailable = options.filingFailures ?? 0;
  const ids = sequentialIdFactory("b");
  const f = await (startSteps === undefined ? world : starts).fixture({ ids, coordinator: true, member: live.member, approvedStore: live.accountingStore, documentBytes: live.filing.bytes,
    dryRun, rosterSheets: options.rosterSheets, onbaseFiling,
    ...(startSteps === undefined ? { reviewedPages: pages } : { startSteps }),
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
  }, record: true, release: true, pageCount: pages.length, operatorEvidence: true, sessions: live.sessions, screenshotCapture: { capture: async context => { assert.equal(context.screenshot.state, "available"); } } });
  assert.equal(live.persistence.size, 0);
  approveFixtureRecords(f, startSteps !== undefined, pages);
  if (startSteps !== undefined) return { ...f, live, mintedIds: ids.minted().length };
  if (options.secondMemberAlreadyPresent) seedSecondMember(f, live);
  const interrupted = await f.canonical.execute(f.parentRun, new AbortController().signal);
  assert.equal(interrupted.run?.lifecycle.state, "queued", "a terminal failed sibling requeues the allow-partial parent");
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

function present({ templates }: RetryWorld, f: OcrFixture, live: ReturnType<typeof pieces>, mintedIds: () => number) {
  const current = (runId = f.parentRun.envelope.runId) => { const run = f.database.authority.runs.get(runId); assert.ok(run); return run; };
  const command = (type: "retry" | "pause" | "resume", run: RunRecord) => ({ commandId: randomUUID(), family: "run" as const,
    type, source: "run-detail" as const, requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: run.envelope.runId, expectedVersion: run.version } });
  const children = () => f.database.authority.runs.listChildren(f.parentRun.envelope.runId).filter(run => run.envelope.workflow === "emergency-contact-member");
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
  return { ...f, snapshot, raw: f.canonical, canonical: { ...f.canonical, step }, facts, persistence: live.persistence, control: live.control, hooks: live.hooks,
    approvedReader: live.approvedReader, current, runCommand: command, children, filing: live.filing, sessionOpens: live.sessions.opens };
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

async function reopen(state: RetryWorld, template: MemberStageTemplate, options: RetryOptions) {
  const { adopted } = state;
  const profile = await copyWorkspace(template, retargetWorkspace);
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
    return present(state, f, live, () => ids.minted().length);
  } catch (error) {
    const index = adopted.lastIndexOf(close);
    if (index >= 0) adopted.splice(index, 1);
    const failures = [error];
    try { await close(); } catch (cleanup) { failures.push(cleanup); }
    try { await profile.close(); } catch (cleanup) { failures.push(cleanup); }
    throw failures.length === 1 ? error : new AggregateError(failures, "copied member-stage reopen failed");
  }
}

async function cleanupRetryWorld({ world, starts, adopted }: RetryWorld) {
  const failures: unknown[] = [];
  try { await world.cleanup(); } catch (error) { failures.push(error); }
  try { await starts.cleanup(); } catch (error) { failures.push(error); }
  for (const close of adopted.splice(0)) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  if (failures.length !== 0) throw new AggregateError(failures, "executor-fixture-closure-unproved");
}

export function createEmergencyContactRetryWorld() {
  const world = createOcrReviewWorld();
  let startProfile: ProfileLocation | undefined;
  const starts = createOcrReviewWorld(async () => {
    assert.ok(startProfile);
    return copyWorkspace(startProfile, retargetWorkspace);
  });
  const templates = new Map<string, MemberStageTemplate>();
  const adopted: (() => Promise<void>)[] = [];
  const state = { world, starts, templates, adopted };
  const reopenTemplate = (template: MemberStageTemplate, options: RetryOptions) => reopen(state, template, options);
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
    const template = await capture(await build(state, options, undefined, options.dryRun));
    templates.set(key, template);
    return template;
  }
  process.on("exit", releaseTemplates);
  return { prepareTemplate, reopenTemplate, releaseTemplates, async prepareStartProfile() {
    const profile = await createBoundProfileFixture();
    const location = profileLocation(profile);
    await profile.closeController();
    startProfile = location;
  }, async startWithSteps(startSteps: OcrFixtureStartSteps,
    { dryRun = false, failApprovedRecordOnce = false, singleContact = false } = {}) {
    const { live, ...started } = await build(state, { failures: 0, failApprovedRecordOnce, singleContact }, startSteps, dryRun);
    return present(state, started, live, () => started.mintedIds);
  }, async startAfterMemberFailure({ failedMemberOnly = false } = {}) {
    const { live, ...started } = await build(state, { failures: 1, failedMemberOnly });
    return present(state, started, live, () => started.mintedIds);
  }, async releaseSources() {
    releaseTemplates();
    await world.cleanup();
  }, cleanup: () => cleanupRetryWorld(state), async fixture(options: RetryOptions = {}) {
    return reopenTemplate(await prepareTemplate(options), options);
  } };
}
