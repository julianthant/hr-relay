import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import readXlsxFile from "read-excel-file/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createI9CheckStartWorld } from "../../support/helpers/backend/i9-check-start-world.js";
import { I9CheckAccountingSchema, I9CheckStartResultSchema } from "../../../src/models/workflows/i9-check/batch.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { terminalEvidenceResult } from "../../../src/models/run/result-record.js";
import { I9CheckRowSchema } from "../../../src/models/workflows/i9-check/check.js";
import { I9CheckCanonicalInput } from "../../../src/models/workflows/i9-check/input.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { buildRunWorkbookSection } from "../../../src/backend/runs/workbooks.js";
import { createOperatorProjection, createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/operator.js";
import { deriveRunEvidenceReceipt } from "../../../src/backend/runs/provenance/evidence-receipt.js";
import { buildRunDetail } from "../../../src/backend/runs/queries/run-detail.js";
import { buildRunLogsWhole } from "../../../src/backend/runs/queries/run-logs.js";
import { aggregateMemberRetryAvailable } from "../../../src/backend/runs/queries/run-retry.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { readDelegationEvidence } from "../../../src/backend/storage/sqlite/delegation-authority.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { logPlainText } from "../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { deriveEvidenceEntryId } from "../../../src/models/trust/evidence-identity.js";
import { OcrPageWorkflowInputSchema } from "../../../src/models/workflows/ocr-page/input.js";
import { READ_AT } from "../../support/fixtures/ocr/source-pages.js";
import { assertContinuedWorksheetReceipt, rerunAfterWorksheetChoice } from "../../support/helpers/backend/worksheet-choice-continuation.js";
import { i9CheckModule } from "../../support/helpers/registered-workflows.js";
import { deriveRunStatus } from "../../../src/rules/runs/run-status.js";

describe.each([
  { multiSheet: "conflicting", rerun: false },
  { multiSheet: "conflicting", rerun: true },
  { multiSheet: "blank-pps-id", rerun: false },
] as const)("I-9 Start worksheet choices ($multiSheet, interrupted Rerun $rerun)", ({ multiSheet, rerun }) => {
  const world = createI9CheckStartWorld();
  const signal = new AbortController().signal;
  let f: Awaited<ReturnType<typeof world.fixture>>;

  beforeAll(async () => {
    f = await world.fixture({ multiSheet, singlePdf: true });
    await f.canonical.execute(f.run, signal);
    f.approveNext();
  });
  afterAll(world.cleanup);

  it("takes the selected second-sheet values", async () => {
    const { run: parked } = await f.canonical.execute(f.run, signal);
    assert.ok(parked?.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === "worksheet-row-choice");
    const authority = f.database.authority;
    assert.equal(authority.runs.listChildren(parked.envelope.runId).filter(child => child.envelope.workflow === "i9-check").length, 0);
    const choice = buildRunWorkbookSection(authority, parked).referenceChoices?.[0];
    assert.ok(choice?.resolution.state === "available");
    assert.equal(choice.key, "10000001");
    const decision = choice.resolution.decision?.options[0]?.input;
    assert.ok(decision?.kind === "candidate");
    expect(Object.fromEntries(decision.table.columns.map(({ id, label }) => [id, label]))).toEqual({
      row: "Row", eid: "Employee ID", ppsEid: "PPS ID", separationDate: "Separation Date", "roster.action": "Action",
    });
    const { candidates, target } = choice.resolution;
    const choose = (sheetId: string) => {
      const row = candidates.find(row => row.sheetId === sheetId);
      assert.ok(row?.referenceDigest !== undefined && row.workbookVersion !== undefined);
      return f.canonical.kernel.execute({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator",
        family: "run", type: "resolve-workbook-reference-row", source: "run-detail", target,
        payload: { referenceDigest: row.referenceDigest, workbookVersion: row.workbookVersion, sheetId: row.sheetId, rowId: row.rowId } });
    };
    const assertInvalidHistoryRow = () => {
      const refused = choose("history");
      assert.ok(refused.state === "rejected" && refused.code === "invalid-state", JSON.stringify(refused));
      assert.match(refused.message, /retention roster row is invalid/u);
      const stillParked = authority.runs.get(parked.envelope.runId);
      assert.deepEqual(stillParked?.lifecycle, parked.lifecycle);
      assert.equal(stillParked?.version, parked.version);
      assert.equal(authority.gateResults.get(`${parked.envelope.runId}:worksheet-row-choice`), undefined);
    };
    if (multiSheet === "blank-pps-id") assertInvalidHistoryRow();
    const result = choose("archive");
    assert.equal(result.state, "applied", JSON.stringify(result));
    const continued = rerun ? rerunAfterWorksheetChoice(f, f.root.descriptor, parked) : undefined;
    const active = continued?.rerun ?? f.run;
    const settled = await f.canonical.execute(active, signal);
    assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "done");
    const stored = authority.runResults.get(active.envelope.runId); assert.ok(stored);
    const output = I9CheckStartResultSchema.parse(stored.result.value);
    expect(output.tracker.rows.map(row => row.ppsEid)).toEqual(["000067890", "000012345"]);
    if (continued !== undefined) {
      assert.ok(stored.dependencies.some(dependency => dependency.state === "delegation-resolved" && dependency.nodeId === "read-documents"
        && dependency.parentRunId === parked.envelope.runId));
      assertContinuedWorksheetReceipt(f, f.root.descriptor, continued);
    }
  });
});

describe("I-9 Start with typed OCR values", () => {
  const world = createI9CheckStartWorld();
  afterAll(world.cleanup);

  it("validates one original PDF before Start and admits manual readings for its exact pages", async () => {
    const f = await world.fixture();
    const descriptor = f.root.descriptor;
    const options = { dryRun: true, workbookReferences: [{ entry: 1, libraryId: f.referenceId, sheetId: "history", expectedVersion: f.library.read(f.referenceId).version }] };
    const first = { ...f.input.documents[0], readingId: randomUUID(), reading: { kind: "subscription" } };
    const input = { ...f.input, documents: [first] };
    const reading = (sourcePage: number, pageKind: string) => JSON.stringify({ sourcePage, pageKind, readAt: READ_AT, record: null });
    const entry = (readings: string[]) => ({ workflow: "ocr", step: "page-readings", facts: { readings } });
    const manual = entry([reading(1, "blank"), reading(2, "unrelated")]);
    assert.throws(() => f.canonical.start(descriptor, input, { ...options, stepOmissions: [entry([reading(1, "i9-section1")])] }),
      /omission facts are invalid at: readings/u);
    assert.throws(() => f.canonical.start(descriptor, { ...input, documents: [first, f.input.documents[1]] }, { ...options, stepOmissions: [manual] }),
      /Start with one document/u);
    const run = f.canonical.start(descriptor, input, { ...options, stepOmissions: [manual,
      { workflow: "ocr", step: "review-records", facts: { outcome: "leave unverified" } },
      { workflow: "ocr", step: "identity-lookups", facts: { outcome: "leave unverified" } },
      { workflow: "ocr", step: "signer-lookups", facts: { outcome: "leave unverified" } },
      { workflow: "ocr", step: "approval", facts: { release: "withhold" } },
    ] });
    await f.canonical.execute(run, new AbortController().signal);
    const authority = f.database.authority;
    const [child] = authority.runs.listChildren(run.envelope.runId);
    expect(child?.envelope.workflow).toBe("ocr");
    assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "done");
    const pages = authority.runs.listChildren(child.envelope.runId);
    assert.ok(pages.every(page => page.lifecycle.state === "terminal" && page.lifecycle.outcome === "done"));
    expect(pages.map(page => OcrPageWorkflowInputSchema.parse(page.input.parsed.value)).map(({ page, reading: value }) =>
      [page.sourcePage, value.kind === "manual" ? value.extraction.source : null]).toSorted()).toEqual([
      [1, { kind: "operator", actorId: "local-operator" }], [2, { kind: "operator", actorId: "local-operator" }],
    ]);
    expect(f.publishCalls).toEqual([]);
  });
});

describe("one I-9 PDF Start through admitted children", () => {
  const world = createI9CheckStartWorld();
  let f: Awaited<ReturnType<typeof world.fixture>>;
  beforeAll(async () => { f = await world.fixture({ multiSheet: true }); });
  afterAll(world.cleanup);

  it("i9-check-start/pdfs — admits two original PDFs as children of one parent", async () => {
    expect(f.input.documents).toHaveLength(2);
    const first = await f.canonical.step(f.run, new AbortController().signal);
    expect(first.outcome.state).toBe("yielded-delegation");
    const documents = f.database.authority.runs.listChildren(f.run.envelope.runId);
    expect(documents).toHaveLength(2);
    expect(documents.every(child => child.envelope.workflow === "ocr" && child.lifecycle.state === "queued")).toBe(true);
    expect(f.database.authority.delegationManifests.listByParentRun(f.run.envelope.runId)).toHaveLength(1);
  });
  it("admits each PDF's own page children before resolving any review", async () => {
    for (let document = 0; document < 2; document += 1) {
      const next = await f.canonical.step(f.run, new AbortController().signal);
      expect(next.run.envelope.workflow).toBe("ocr");
      expect(next.outcome.state).toBe("yielded-delegation");
      const pages = f.database.authority.runs.listChildren(next.run.envelope.runId);
      expect(pages).toHaveLength(2);
      expect(pages.every(page => page.envelope.workflow === "ocr-page")).toBe(true);
    }
  });
  it("reads the original pages and parks the first PDF for explicit review without publishing results", async () => {
    const result = await f.canonical.execute(f.run, new AbortController().signal);
    expect(result.run?.lifecycle.state, JSON.stringify(result.outcomes)).toBe("queued");
    const documents = f.database.authority.runs.listChildren(f.run.envelope.runId);
    expect(documents).toHaveLength(2);
    expect(documents.every(child => child.envelope.workflow === "ocr")).toBe(true);
    for (const child of documents) expect(child.input.parsed.value).toMatchObject({ roster: null });
    expect(documents.filter(child => child.lifecycle.state === "parked-gate"), JSON.stringify({ outcomes: result.outcomes, failures: result.outcomes.flatMap(outcome => outcome.state === "failed" ? [f.database.authority.failures.get(outcome.failureId)].map(failure => ({ nodeId: failure?.nodeId, taskId: failure?.taskId, code: failure?.code, summary: failure?.summary })) : []) })).toHaveLength(1);
    expect(f.database.authority.workbooks.list().filter(workbook => workbook.libraryId.startsWith("workflow:"))).toHaveLength(0);
  });
  it("resumes the same parent after the first exact OCR approval and parks the next original PDF", async () => {
    expect(f.changeDefaultReference()).not.toBe(f.referenceId);
    const first = f.approveNext();
    const result = await f.canonical.execute(f.run, new AbortController().signal);
    expect(result.run?.lifecycle.state).toBe("queued");
    const documents = f.database.authority.runs.listChildren(f.run.envelope.runId);
    expect(documents.find(child => child.envelope.runId === first)?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
    expect(documents.filter(child => child.lifecycle.state === "parked-gate"), JSON.stringify({ outcomes: result.outcomes, failures: result.outcomes.flatMap(outcome => outcome.state === "failed" ? [f.database.authority.failures.get(outcome.failureId)].map(failure => ({ nodeId: failure?.nodeId, taskId: failure?.taskId, code: failure?.code, summary: failure?.summary })) : []) })).toHaveLength(1);
    expect(f.database.authority.runs.listChildren(f.run.envelope.runId).filter(child => child.envelope.workflow === "i9-check")).toHaveLength(0);
  });
  it("checks both corrected people and publishes one workbook and the configured tracker before completing", async () => {
    f.approveNext();
    const result = await f.canonical.execute(f.run, new AbortController().signal);
    const failures = result.outcomes.filter(outcome => outcome.state === "failed").map(outcome => f.database.authority.failures.get(outcome.failureId)?.summary);
    expect(result.run?.lifecycle, failures.join(", ")).toMatchObject({ state: "terminal", outcome: "done" });
    const terminal = f.database.authority.runResults.get(f.run.envelope.runId); assert.ok(terminal);
    const output = I9CheckStartResultSchema.parse(terminal.result.value);
    expect(output.personCount).toBe(2);
    expect(output.tracker.rows.map(row => [row.ucpathEmplId, row.action])).toEqual([["10000001", "Keep"], ["10000002", "Keep"]]);
    expect(output.tracker.rows.map(row => row.ppsEid)).toEqual(["000012345", "000012345"]);
    expect(output.reference.snapshot).toMatchObject({ libraryId: f.referenceId, version: f.referenceVersion, worksheets: [{ sheetId: "history", name: "Action History" }] });
    expect(output.reference.snapshot.rows.map(row => row.matches.map(match => [match.sheetId, match.rowId]))).toEqual([[["history", "person-0"]], []]);
    expect(output.referenceSources?.map(source => source.reference.snapshot.worksheets[0]?.sheetId)).toEqual(["history", "archive"]);
    expect(f.readRefusals).toEqual(new Set(["missing run", "foreign claim", "altered input", "foreign type", "altered fields"]));
    expect(output.people.map(person => person.sources.length)).toEqual([2, 2]);
    for (const document of f.database.authority.runs.listChildren(f.run.envelope.runId).filter(child => child.envelope.workflow === "ocr")) {
      const lookups = f.database.authority.runs.listChildren(document.envelope.runId).filter(child => child.envelope.workflow === "i9-lookup");
      expect(lookups.length).toBeGreaterThan(0);
      for (const lookup of lookups) {
        expect(lookup.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
        expect(f.database.authority.runResults.get(lookup.envelope.runId)?.result.value).toMatchObject({ i9Status: "not-found", signerName: "" });
      }
    }

    const workbooks = f.database.authority.workbooks.list().filter(workbook => workbook.libraryId.startsWith("workflow:"));
    expect(workbooks).toHaveLength(1);
    expect(workbooks[0].libraryId).toBe(output.workbook.libraryId);
    expect(workbooks[0].workbook.sheets[0].rows).toHaveLength(3);
    expect(f.library.catalog().find(entry => entry.libraryId === output.workbook.libraryId)?.state.origin).toMatchObject({
      kind: "workflow", workflowId: "i9-check-start", runId: f.run.envelope.runId, rowCount: 2, rowSubject: "person",
    });
    const config = f.database.authority.configSnapshots.get(f.run.envelope.configSnapshotId); assert.ok(config);
    const sheets = await readXlsxFile(readFileSync(config.config.paths.i9CheckTrackerPath));
    expect(sheets.find(sheet => sheet.sheet === "I-9 Check")?.data).toHaveLength(3);
    expect(f.database.authority.artifactOutbox.listPending()).toHaveLength(0);
    expect(f.publishCalls).toHaveLength(1);
    expect(f.projections).toHaveLength(1);
    expect(f.plan?.planned[0]?.outputs).toHaveLength(1);
    expect(f.database.custody.readProfileResourceCustody().writeIntents).toHaveLength(0);
    const people = f.database.authority.runs.listChildren(f.run.envelope.runId).filter(child => child.envelope.workflow === "i9-check");
    expect(people).toHaveLength(2);
    expect(people.map(child => I9CheckCanonicalInput.parse(child.input.parsed.value).roster.rows.map(row => row.eid))).toEqual([["10000001"], ["10000002"]]);
    expect(people.map(child => I9CheckCanonicalInput.parse(child.input.parsed.value).person.dob)).toEqual(["2001-02-03", "2001-02-03"]);
    expect(f.database.authority.delegationManifests.listByParentRun(f.run.envelope.runId)).toHaveLength(2);
  });
  it("derives the unchanged receipt format from the completed native parent and replays it exactly", () => {
    const service = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors: [f.root.descriptor] });
    const receipt = service.ensureReceipt(f.run.envelope.runId);
    expect(receipt.composition).toBe(5);
    expect(receipt.runId).toBe(f.run.envelope.runId);
    expect(receipt.output.find(fact => fact.field === "personCount")).toMatchObject({ state: "satisfied", value: { value: 2 } });
    expect(service.ensureReceipt(f.run.envelope.runId)).toEqual(receipt);
  });
});

describe("an I-9 dry run previews the workbook and leaves every local output untouched", () => {
  const world = createI9CheckStartWorld();
  let f: Awaited<ReturnType<typeof world.fixture>>;
  let trackerBefore: Buffer | null, workbooksBefore: number;
  const trackerBytes = () => {
    const config = f.database.authority.configSnapshots.get(f.run.envelope.configSnapshotId); assert.ok(config);
    const path = config.config.paths.i9CheckTrackerPath;
    return existsSync(path) ? readFileSync(path) : null;
  };
  const walk = (runId: string): ReturnType<typeof f.database.authority.runs.listChildren> =>
    f.database.authority.runs.listChildren(runId).flatMap(child => [child, ...walk(child.envelope.runId)]);
  const documents = () => f.database.authority.runs.listChildren(f.run.envelope.runId).filter(child => child.envelope.workflow === "ocr");
  beforeAll(async () => {
    f = await world.fixture({ dryRun: true });
    trackerBefore = trackerBytes();
    workbooksBefore = f.database.authority.workbooks.list().length;
  });
  afterAll(world.cleanup);

  it("i9-check-start/dry-run — plans no output and parks the first of two PDFs for review", async () => {
    expect(f.plan?.planned[0]?.outputs).toBeUndefined();
    const result = await f.canonical.execute(f.run, new AbortController().signal);
    expect(result.run?.lifecycle.state).toBe("queued");
    expect(documents()).toHaveLength(2);
    expect(documents().filter(child => child.lifecycle.state === "parked-gate")).toHaveLength(1);
    expect(walk(f.run.envelope.runId).every(child => child.envelope.dryRun === true)).toBe(true);
  });
  it("resumes after the first approval and parks the second PDF", async () => {
    const first = f.approveNext();
    const result = await f.canonical.execute(f.run, new AbortController().signal);
    expect(result.run?.lifecycle.state).toBe("queued");
    expect(documents().find(child => child.envelope.runId === first)?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
    expect(documents().filter(child => child.lifecycle.state === "parked-gate")).toHaveLength(1);
    expect(walk(f.run.envelope.runId).every(child => child.envelope.dryRun === true)).toBe(true);
  });
  it("checks both people for real, previews the save and never starts the tracker", async () => {
    f.approveNext();
    const result = await f.canonical.execute(f.run, new AbortController().signal);
    expect(result.run?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
    const descendants = walk(f.run.envelope.runId);
    expect(descendants.every(child => child.envelope.dryRun === true)).toBe(true);
    for (const child of descendants) expect(child.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
    for (const child of descendants) expect(f.database.authority.runResults.get(child.envelope.runId)?.result.value).not.toHaveProperty("kind", "publication-dry-run-preview");
    const people = f.database.authority.runs.listChildren(f.run.envelope.runId).filter(child => child.envelope.workflow === "i9-check");
    expect(people.map(child => I9CheckCanonicalInput.parse(child.input.parsed.value).ocrRunId).toSorted())
      .toEqual(documents().map(child => child.envelope.runId).toSorted());
    expect(people.map(child => {
      const row = I9CheckRowSchema.parse(Reflect.get(f.database.authority.runResults.get(child.envelope.runId)?.result.value as object, "row"));
      return [row.ucpathEmplId, row.action];
    }).toSorted()).toEqual([["10000001", "Keep"], ["10000002", "Keep"]]);
    for (const document of documents()) {
      const lookups = f.database.authority.runs.listChildren(document.envelope.runId).filter(child => child.envelope.workflow === "i9-lookup");
      expect(lookups.length).toBeGreaterThan(0);
      for (const lookup of lookups) expect(f.database.authority.runResults.get(lookup.envelope.runId)?.result.value).toMatchObject({ i9Status: "not-found", signerName: "" });
    }
    const terminal = f.database.authority.runResults.get(f.run.envelope.runId); assert.ok(terminal);
    expect(terminal.result.value).toMatchObject({ kind: "publication-dry-run-preview", externalCommit: "none", coverage: { state: "full" } });
    const steps = Reflect.get(terminal.result.value as object, "steps") as { nodeId: string; state: string; reason?: string }[];
    expect(steps.find(step => step.nodeId === "save-workbook")).toEqual({ nodeId: "save-workbook", state: "publication-preview" });
    expect(steps.find(step => step.nodeId === "publish-results")).toEqual({ nodeId: "publish-results", state: "unavailable", reason: "requires-unsubmitted-output" });
    expect(steps.filter(step => step.nodeId !== "save-workbook" && step.nodeId !== "publish-results").every(step => step.state === "exercised" || step.state === "not-run")).toBe(true);
    expect(f.publishCalls).toEqual([]);
    expect(f.database.authority.workbooks.list()).toHaveLength(workbooksBefore);
    expect(f.projections).toEqual([]);
    expect(f.database.authority.generatedArtifacts.list().flatMap(file => file.updates.filter(update => update.record.sourceRunId === f.run.envelope.runId))).toEqual([]);
    expect(trackerBytes()).toEqual(trackerBefore);
  });
});

function readFixtureTimeline(f: Awaited<ReturnType<ReturnType<typeof createI9CheckStartWorld>["fixture"]>>) {
  const { reader, close } = bindFixtureLogFiles(f.database, f.harness.authority.profile);
  return { timeline: { ...f.database.authority.timelineEvents, ...reader }, [Symbol.dispose]: close };
}

describe("I-9 Check Start omissions", () => {
  const world = createI9CheckStartWorld();
  afterEach(world.cleanup);

  it("shows unavailable evidence in the stopped dry-run preview", async () => {
    const f = await world.fixture({ dryRun: true, selection: { selectedStepKeys: [],
      stepOmissions: ["documents", "roster-reference", "retention", "publication"].map(step => ({ step, facts: {} })) } });
    const { database, clock, root: { descriptor } } = f;
    using logs = readFixtureTimeline(f);
    const { run } = await f.canonical.execute(f.run, new AbortController().signal);
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    const runId = run.envelope.runId, reader = f.canonical.lifecycle, stateRoot = f.harness.authority.stateRoot;
    const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
    const projection = createOperatorProjection({ database, timeline: logs.timeline, stateRoot, clock, reader, appVersion: "0.1.0",
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority), descriptors });
    projection.ingestFromTimeline();
    const deps = createOperatorRunDetail({ database, timeline: logs.timeline, stateRoot, projection, runReader: reader, canonical: { database, reader, descriptors } });
    const preview = buildRunLogsWhole(deps, runId, projection.runFold(runId), run).payload.dryRunPreview;
    assert.ok(preview?.state === "available");
    expect(preview.stages.find(stage => stage.id === "save-workbook")).toMatchObject({ state: "skipped", detail: "required-evidence-unavailable" });
  });

  it.each([
    { step: "documents", omitted: ["documents", "roster-reference", "retention", "publication"], review: false },
    { step: "roster-reference", omitted: ["roster-reference", "retention", "publication"], review: true },
    { step: "retention", omitted: ["retention", "publication"], review: true },
    { step: "publication", omitted: ["publication"], review: true },
  ])("settles the $step omission without saving or projecting the tracker", async ({ step, omitted, review }) => {
    const signal = new AbortController().signal;
    const f = await world.fixture({ ...(step === "roster-reference" ? { multiSheet: "conflicting" as const } : {}), selection: {
      selectedStepKeys: ["documents", "roster-reference", "retention", "publication"].filter(key => !omitted.includes(key)),
      stepOmissions: omitted.map(key => ({ step: key, facts: {} })),
    } });
    const { root: { descriptor }, database, run: queued, clock } = f;
    using logs = readFixtureTimeline(f);
    const runId = queued.envelope.runId;
    if (review) for (let i = 0; i < 2; i++) {
      const reviewing = await f.canonical.execute(queued, signal);
      const failures = reviewing.outcomes.flatMap(outcome => outcome.state === "failed"
        ? [database.authority.failures.get(outcome.failureId)?.summary] : []);
      expect(database.authority.runs.listChildren(runId).some(child => child.lifecycle.state === "parked-gate"), JSON.stringify(failures)).toBe(true);
      f.approveNext();
    }
    const { run } = await f.canonical.execute(queued, signal);
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    const result = database.authority.runResults.get(runId);
    assert.ok(result);
    const publication = step === "publication";
    if (publication) expect(result.result.value).toMatchObject({ personCount: 2, workbook: { state: "omitted", step } });
    else expect(result.result.value).toEqual({ state: "stopped", reason: "retention-results-unavailable" });
    expect(f.plan?.planned[0]?.outputs).toBeUndefined();
    expect(f.publishCalls).toEqual([]);
    expect(f.projections).toEqual([]);
    expect(database.authority.writeIntents.listByRun(runId)).toEqual([]);
    expect(database.authority.runs.listChildren(runId).some(child => child.envelope.workflow === "i9-check")).toBe(publication);
    if (step === "roster-reference") expect(database.authority.gateResults.get(`${runId}:worksheet-row-choice`)).toBeUndefined();
    if (!review) expect(database.authority.runs.listChildren(runId)).toEqual([]);

    const { receipt } = deriveRunEvidenceReceipt({ descriptor, run, result,
      checkpoints: database.authority.runCheckpoints.listByItem(descriptor.id, run.envelope.itemId),
      delegations: result.dependencies.flatMap(entry => entry.state === "delegation-resolved" || entry.state === "child-resolved"
        ? [readDelegationEvidence(database.authority, entry.parentRunId, entry.nodeId)] : []),
    });
    const receiptEntry = deriveEvidenceEntryId(receipt.receiptId, "output", publication ? "workbook.step" : "reason");
    expect(receipt.output.find(fact => fact.id === receiptEntry))
      .toMatchObject({ state: "satisfied", value: { value: publication ? "publication" : "retention-results-unavailable" } });

    const assertPublicationTimeline = () => {
      const reader = f.canonical.lifecycle;
      const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
      const stateRoot = f.harness.authority.stateRoot;
      const projection = createOperatorProjection({ database, timeline: logs.timeline, stateRoot, clock, reader, appVersion: "0.1.0",
        descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority), descriptors });
      projection.ingestFromTimeline();
      const deps = createOperatorRunDetail({ database, timeline: logs.timeline, stateRoot, projection, runReader: reader, canonical: { database, reader, descriptors } });
      const detail = buildRunDetail(deps, runId);
      const publicationStep = detail.timeline.steps?.find(entry => entry.key === "publication");
      assert.ok(publicationStep);
      expect(publicationStep.typedValues?.title).toBe(publication ? "Operator-entered values" : undefined);
      const section = buildRunLogsWhole(deps, runId, projection.runFold(runId), run);
      const log = projectRunLogs({ detail, logs: section.payload, sections: [], unavailableEvidence: [] }, { artifactUrl: () => "unused" });
      const publicationStage = log.timeline.find(stage => stage.id === "publication");
      const line = log.steps.find(entry => entry.id === publicationStage?.stepId);
      assert.ok(line, JSON.stringify(log.timeline));
      expect(logPlainText([line])).toContain(publication ? "Done outside Relay" : "Required evidence unavailable");
    };
    assertPublicationTimeline();
  });
});

describe("an I-9 batch held on a failed UCPath lookup", () => {
  const world = createI9CheckStartWorld();
  afterAll(world.cleanup);

  it.each(["retry", "cancel"] as const)("supports %s after one of two approved person checks fails", async action => {
    const searches: string[] = [];
    let reviewing = true, failSearch = true;
    const f = await world.fixture({ singlePdf: true, personMatch: "none", onNameSearch(name) {
      if (reviewing) return;
      searches.push(name);
      if (failSearch && name !== searches[0]) throw new Error("Synthetic UCPath lookup failure");
    } });
    const signal = new AbortController().signal;
    const { authority } = f.database, { runId, workflow, itemId } = f.run.envelope;
    const trackerPath = authority.configSnapshots.get(f.run.envelope.configSnapshotId)?.config.paths.i9CheckTrackerPath;
    assert.ok(trackerPath);
    const readTracker = () => existsSync(trackerPath) ? readFileSync(trackerPath) : null;
    const trackerBefore = readTracker();
    const assertUnpublished = () => {
      expect(authority.runCheckpoints.listByItem(workflow, itemId, runId)
        .filter(row => ["read-accounting", "read-rows", "save-workbook", "publish-results"].includes(row.nodeId))).toEqual([]);
      expect(authority.workbooks.list().filter(workbook => workbook.libraryId.startsWith("workflow:"))).toEqual([]);
      expect(f.publishCalls).toEqual([]);
      expect(f.projections).toEqual([]);
      expect(readTracker()).toEqual(trackerBefore);
    };
    await f.canonical.execute(f.run, signal);
    expect(authority.ocrReviews.latest(f.approveNext())?.records).toHaveLength(4);
    reviewing = false;
    const { run: held } = await f.canonical.execute(f.run, signal);
    assert.ok(held);
    expect(deriveRunStatus({ ...held, delegationWait: authority.dependencies.waitState(runId) })).toBe("blocked");
    expect(authority.runResults.get(runId)).toBeUndefined();
    assertUnpublished();

    const people = () => authority.runs.listChildren(runId).filter(child => child.envelope.workflow === "i9-check");
    expect(people()).toHaveLength(2);
    const complete = people().find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done");
    const failed = people().find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
    assert.ok(complete && failed?.lifecycle.state === "terminal" && failed.lifecycle.failureId);
    expect(authority.failures.get(failed.lifecycle.failureId)).toMatchObject({ code: "PERSON_LOOKUP_UCPATH_SEARCH_FAILED", nodeId: "name-search" });
    const personName = (child: RunRecord) => I9CheckCanonicalInput.parse(child.input.parsed.value).person.name;
    const completedName = personName(complete), failedName = personName(failed);
    expect(searches).toEqual([completedName, failedName]);
    const descriptors = [f.root.descriptor, i9CheckModule.descriptor];
    const retryAvailable = (child: RunRecord) => aggregateMemberRetryAvailable(authority, f.canonical.lifecycle,
      child, id => descriptors.find(descriptor => descriptor.id === id));
    expect(retryAvailable(failed)).toBe(true);
    expect(retryAvailable(complete)).toBe(false);
    const completedId = complete.envelope.runId;
    const receiptService = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors });
    const receipt = receiptService.ensureReceipt(completedId);
    const readEvidence = () => ({
      result: authority.runResults.get(completedId),
      checkpoints: authority.runCheckpoints.listByItem(complete.envelope.workflow, complete.envelope.itemId, completedId),
      receipt: authority.evidenceReceipts.findByRun(completedId),
    });
    const evidence = readEvidence();
    assert.ok(evidence.result && evidence.checkpoints.length > 0 && evidence.receipt);
    const target = action === "retry" ? failed : held;
    const command = { commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator",
      family: "run", type: action, source: "run-detail", target: { runId: target.envelope.runId, expectedVersion: target.version } };
    expect(f.canonical.kernel.execute(command).state).toBe("applied");

    if (action === "cancel") {
      const { run: stopped } = await f.canonical.execute(f.run, signal);
      expect(stopped?.lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
      const settlement = authority.runResults.get(runId);
      assert.ok(settlement);
      expect(terminalEvidenceResult(settlement)).toMatchObject({ kind: "lifecycle-evidence", outcome: "cancelled" });
      expect(people()).toHaveLength(2);
      expect(searches).toEqual([completedName, failedName]);
      assertUnpublished();
    } else {
      expect(f.canonical.kernel.execute(command).state).toBe("already-applied");
      const replacement = people().filter(child => child.envelope.retryOf === failed.envelope.runId);
      expect(replacement).toHaveLength(1);
      expect(personName(replacement[0])).toBe(failedName);
      failSearch = false;
      const step = await f.canonical.step(f.run, signal);
      expect(step.run.envelope.runId).toBe(replacement[0].envelope.runId);
      expect(step.outcome.state).toBe("done");
      assertUnpublished();
      const { run: settled } = await f.canonical.execute(f.run, signal);
      expect(settled?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
      const retained = authority.runCheckpoints.listByItem(workflow, itemId, runId).find(row => row.nodeId === "read-accounting");
      assert.ok(retained);
      expect(retained.assertion).toBeUndefined();
      expect(retained.contractFingerprint).toBe(f.root.descriptor.contractFingerprint);
      const accounting = I9CheckAccountingSchema.parse(retained.output.value);
      expect(accounting.people.map(person => [person.state, person.runId])).toEqual([
        ["verified", completedId], ["verified", replacement[0].envelope.runId],
      ]);
      const output = I9CheckStartResultSchema.parse(authority.runResults.get(runId)?.result.value);
      expect(output.tracker.rows.map(row => row.ucpathEmplId)).toEqual(["10000001", "10000002"]);
      expect(authority.workbooks.list().filter(workbook => workbook.libraryId.startsWith("workflow:"))
        .map(workbook => workbook.libraryId)).toEqual([output.workbook.libraryId]);
      const sheets = await readXlsxFile(readFileSync(trackerPath));
      expect(sheets.find(sheet => sheet.sheet === "I-9 Check")?.data).toHaveLength(3);
      expect(f.publishCalls).toHaveLength(1);
      expect(f.projections).toHaveLength(1);
      expect(searches).toEqual([completedName, failedName, failedName]);
    }
    expect(authority.runs.get(completedId)).toEqual(complete);
    expect(authority.runs.get(failed.envelope.runId)).toEqual(failed);
    expect(readEvidence()).toEqual(evidence);
    expect(receiptService.ensureReceipt(completedId)).toEqual(receipt);
  });
});

describe("a partial I-9 batch", () => {
  const world = createI9CheckStartWorld();
  afterAll(world.cleanup);

  it.each([
    { state: "unresolved-identity", missingRosterRow: true, section2Only: false, verifiedCount: 2 },
    { state: "incomplete-section", missingRosterRow: false, section2Only: true, verifiedCount: 0 },
  ])("retains $state pages on the failed run without publishing", async ({ state, missingRosterRow, section2Only, verifiedCount }) => {
    const extraKinds = ["blank", "unrelated", "oath"] as const;
    const f = await world.fixture({ singlePdf: true, missingRosterRow, section2Only,
      extraPages: missingRosterRow ? [...extraKinds.map(kind => ({ kind, eid: "10000001" })),
        { kind: "i9-section1", eid: "10000001", unnamed: true }] : [] });
    const { authority } = f.database, runId = f.run.envelope.runId, signal = new AbortController().signal;
    await f.canonical.execute(f.run, signal);
    const documentRunId = f.approveNext();
    const { run, outcomes } = await f.canonical.execute(f.run, signal);
    expect(run?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
    const failures = outcomes.flatMap(outcome => {
      if (outcome.state !== "failed") return [];
      const failure = authority.failures.get(outcome.failureId);
      return [{ parent: failure?.runId === runId, nodeId: failure?.nodeId, taskId: failure?.taskId, code: failure?.code }];
    });
    expect(failures).toContainEqual(expect.objectContaining({ parent: true, nodeId: "read-rows", code: "I9_CHECK_PARTIAL_BATCH" }));
    const checkpoint = authority.runCheckpoints.listByItem(f.root.descriptor.id, f.run.envelope.itemId)
      .find(row => row.runId === runId && row.nodeId === "read-accounting");
    assert.ok(checkpoint && checkpoint.assertion === undefined && checkpoint.contractFingerprint === f.root.descriptor.contractFingerprint,
      "Expected the parent accounting task checkpoint for the registered workflow graph");
    const accounting = I9CheckAccountingSchema.parse(checkpoint.output.value);
    expect(accounting).toMatchObject({ state: "partial", personCount: verifiedCount, verifiedCount, refusedCount: 0 });
    const unresolved = accounting.heldPages.filter(page => page.state !== "ignored" && page.source.sourcePage !== 8);
    expect(unresolved).toHaveLength(2);
    expect(unresolved.map(page => page.state)).toEqual([state, state]);
    const ignored = accounting.heldPages.filter(page => page.state === "ignored");
    expect(ignored.map(({ source }) => [source.sourcePage, source.pageKind, source.disposition, source.section, source.recordId])).toEqual(
      missingRosterRow ? [[5, "blank", "blank", null, null], [6, "unrelated", "unrelated", null, null], [7, "oath", "wrong-form", null, null]] : []);
    const unnamed = accounting.heldPages.find(({ source }) => source.sourcePage === 8);
    if (missingRosterRow) {
      const extractionId: unknown = expect.any(String);
      expect(unnamed).toMatchObject({ state: "unresolved-identity", source: {
        pageKind: "i9-section1", section: "i9-section1", disposition: "record", child: { state: "done", extractionId },
      } });
    }
    const sources = [...accounting.people.filter(person => !missingRosterRow || person.eid !== "10000002")
      .flatMap(person => person.sources), ...accounting.heldPages.map(page => page.source)]
      .toSorted((a, b) => a.sourcePage - b.sourcePage);
    const pageRuns = authority.runs.listChildren(documentRunId).filter(child => child.envelope.workflow === "ocr-page");
    expect(sources.map(source => source.sourcePage)).toEqual(f.input.documents[0].reading.kind === "manual"
      ? f.input.documents[0].reading.assertions.map(assertion => assertion.sourcePage) : []);
    expect(sources.map(source => source.child?.runId).toSorted()).toEqual(pageRuns.map(child => child.envelope.runId).toSorted());
    for (const source of sources) expect(source).toMatchObject({
      ocrRunId: documentRunId, documentId: f.input.documents[0].document.id, documentSha256: f.input.documents[0].document.sha256,
      readingId: f.input.documents[0].readingId, child: { state: "done" },
    });
    if (section2Only) expect(accounting.heldPages.map(({ source }) => [source.sourcePage, source.section]))
      .toEqual([[1, "i9-section2"], [2, "i9-section2"]]);
    expect(accounting.rosterVersions).toEqual(section2Only ? [] : [{ libraryId: f.referenceId, sheetId: "history", version: f.referenceVersion }]);
    const people = authority.runs.listChildren(runId).filter(child => child.envelope.workflow === "i9-check");
    expect(people).toHaveLength(verifiedCount);
    expect(people.every(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done")).toBe(true);
    if (missingRosterRow) assertMissingRosterLookups(f, accounting);
    expect(f.publishCalls).toEqual([]);
    expect(f.projections).toEqual([]);
    expect(authority.writeIntents.listByRun(runId)).toEqual([]);
    const evidence = authority.runResults.get(runId);
    assert.ok(evidence);
    expect(terminalEvidenceResult(evidence)).toMatchObject({ kind: "failed-evidence" });
  });
});

function assertMissingRosterLookups(f: Awaited<ReturnType<ReturnType<typeof createI9CheckStartWorld>["fixture"]>>,
  accounting: ReturnType<typeof I9CheckAccountingSchema.parse>) {
  const { authority } = f.database;
  const people = authority.runs.listChildren(f.run.envelope.runId).filter(child => child.envelope.workflow === "i9-check");
  const unresolved = accounting.heldPages.filter(page => page.state !== "ignored" && page.source.sourcePage !== 8);
  const [sibling, missing] = accounting.people;
  assert.ok(sibling?.state === "verified" && missing?.state === "verified");
  expect([sibling.eid, missing.eid]).toEqual(["10000001", "10000002"]);
  expect(sibling.sources.map(source => [source.sourcePage, source.section])).toEqual([[1, "i9-section1"], [2, "i9-section2"]]);
  expect(missing.sources.map(source => [source.sourcePage, source.section])).toEqual([[3, "i9-section1"], [4, "i9-section2"]]);
  expect(unresolved).toEqual(missing.sources.map(source => ({ state: "unresolved-identity", reason: "missing-roster-row", source })));
  expect(missing.result.row).toMatchObject({ action: "", notes: "No roster separation date; review manually." });
  expect(people.map(child => I9CheckCanonicalInput.parse(child.input.parsed.value).roster.rows.map(row => row.eid))).toEqual([["10000001"], []]);
  for (const [index, child] of people.entries()) {
    const person = accounting.people[index];
    assert.ok(person?.state === "verified");
    expect(person.runId).toBe(child.envelope.runId);
    expect(person.result).toMatchObject({ identity: { status: "found", eid: person.eid }, row: { ucpathEmplId: person.eid, foundInUcpath: "Yes" } });
    expect(authority.runResults.get(child.envelope.runId)?.result.value).toEqual(person.result);
  }
}
