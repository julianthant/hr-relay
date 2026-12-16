import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { startAdmissionFixture } from "../../../../support/helpers/backend/start-admission-world.js";
import { unexpectedWorkbookSync } from "../../../../support/helpers/backend/workbook-sync.js";
import { singleAppliedRunId } from "../../../../support/fixtures/operator-command-fixtures.js";
import { WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { withTriggersDropped } from "../../../../support/fixtures/storage/predecessor-worker-custody.js";
import { createWorkbookLibraryService } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import { workflowModuleOf } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { ExplainRunViewSchema } from "../../../../../src/backend/runs/explain/explain-run.js";
import { StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import { RerunValuesResponseSchema } from "../../../../../src/models/dashboard/rerun-values.js";
import { RunDetailSectionResponseSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { parseRunWorkbookReference } from "../../../../../src/models/dashboard/workbooks.js";
import { CommandResultSchema } from "../../../../../src/rules/commands/commands.js";
import { I9CheckStartInput, I9_CHECK_REFERENCE } from "../../../../../src/models/workflows/i9-check/start.js";
import { ONBOARDING_ROSTER_FIELDS, ONBOARDING_ROSTER_TYPE_ID } from "../../../../../src/models/workflows/onboarding/roster.js";
import { REFERENCE_CHECK_ID } from "../../../../../src/models/processing/workbooks/reference-fields.js";
import { writeWorkbookXlsx } from "../../../../../src/rules/spreadsheets/workbook-io.js";
import { canonicalJsonStringify } from "../../../../../src/rules/validation/canonical-json.js";

vi.mock("../../../../../src/backend/runs/start/ocr-readiness.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../../src/backend/runs/start/ocr-readiness.js")>(),
  createOcrStartReadiness: () => ({ ocrProviderAvailable: () => true, prepareOcrProvider: async () => {} }),
}));

it("admits the fixed ordinary Person Lookup and serves private, run-scoped release evidence", async () => {
  const f = await startAdmissionFixture();
  try {
    const root = f.profile.workspace;
    const sample = "tests/support/fixtures/documents/synthetic-sample.pdf";
    mkdirSync(dirname(join(root, sample)), { recursive: true });
    mkdirSync(join(root, "config"), { recursive: true });
    copyFileSync(sample, join(root, sample));
    copyFileSync("config/test-data.json", join(root, "config", "test-data.json"));
    const eid = "10000001";
    const now = f.clock.now().toISOString();
    writeFileSync(join(root, "config", "test-data.local.json"), JSON.stringify({
      schemaVersion: 1, files: {}, inputs: { personLookupCanaryEid: { value: eid, valueId: randomUUID(), updatedAt: now } },
    }), { mode: 0o600 });

    const ingress = { workflowId: "person-lookup", testSubject: "person-lookup-canary", submissions: [{}], dryRun: false };
    for (const change of [
      { submissions: [{ emplId: eid }] },
      { selectedStepKeys: ["lookup"] },
      { dryRun: true },
      { workflowId: "work-study", testSubject: "work-study-canary" },
    ]) {
      const refused = await f.post("start-plans", { ...ingress, ...change });
      assert.equal(refused.status, 409);
    }

    const start = async (request: unknown) => {
      const response = await f.post("start-plans", request);
      const body = await response.text();
      assert.equal(response.status, 200, body);
      const plan = StartPlanWireSchema.parse(JSON.parse(body));
      assert.deepEqual(plan.refused, []);
      assert.equal(plan.planned.length, 1);
      const result = CommandResultSchema.parse(await (await f.post("commands", {
        commandId: randomUUID(), family: "start", type: "start-run", source: "run-start",
        requestedBy: "local-operator", requestedAt: now,
        target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints,
      })).json());
      assert.equal(result.state, "applied");
      return { body, plan, runId: singleAppliedRunId(result) };
    };
    const canary = await start(ingress);
    assert.equal(canary.body.includes(eid), false);
    assert.equal(canary.plan.dryRun, false);
    assert.equal(canary.plan.planned[0]?.title, "Protected test subject");
    const db = f.context.database;
    const run = db.authority.runs.get(canary.runId);
    assert.ok(run);
    assert.equal(run.input.parsed.protectedBindings[0]?.name, "personLookupCanaryEid");
    const origin = `http://127.0.0.1:${String(f.dashboard.port)}`;
    const explain = (runId: string, query = "") => fetch(`${origin}/api/v1/runs/${runId}/explain${query}`, { headers: { origin } });
    const readCounts = async () => {
      const response = await explain(canary.runId);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = await response.text();
      assert.equal(body.includes(eid), false);
      const view = ExplainRunViewSchema.parse(JSON.parse(body));
      assert.equal(view.runId, canary.runId);
      assert.equal(view.workflowId, ingress.workflowId);
      assert.equal(view.dryRun, false);
      return view.writeSafetyCounts;
    };
    assert.deepEqual(await readCounts(), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    assert.equal((await explain(canary.runId, `?cursor=lc:${"a".repeat(64)}:1`)).status, 409);
    const ordinary = await start({ workflowId: ingress.workflowId, dryRun: false, submissions: [{ emplId: "10000002" }] });
    assert.equal((await explain(ordinary.runId)).status, 404);
    const other = await start({ workflowId: "separations", dryRun: true, submissions: [{ documentNumber: "4510" }] });
    assert.equal((await explain(other.runId)).status, 404);

    const intent = { ...WRITE_INTENT_ATTEMPTING, runId: canary.runId, workflowId: ingress.workflowId, itemId: run.envelope.itemId };
    const attempt = { ...WRITE_ATTEMPT, runId: canary.runId };
    f.context.admission.checks.assertAuthorityDatabase(f.profile.path);
    using raw = new DatabaseSync(f.profile.path);
    raw.exec("BEGIN IMMEDIATE");
    raw.prepare(`INSERT INTO write_intents (id, system, idempotency_key, idempotency_key_digest, status,
      generation, run_id, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(intent.writeIntentId, intent.system, intent.idempotencyKey, intent.idempotencyKeyDigest, intent.status,
        intent.generation, intent.runId, canonicalJsonStringify(intent), intent.createdAt, intent.updatedAt);
    raw.prepare(`INSERT INTO write_attempts (id, intent_id, generation, run_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(attempt.writeAttemptId, attempt.writeIntentId, attempt.generation,
        attempt.runId, canonicalJsonStringify(attempt), attempt.recordedAt);
    raw.exec("COMMIT");
    try {
      assert.deepEqual(await readCounts(), { writeIntents: 1, writeAttempts: 1, confirmedOperations: 0 });
    } finally {
      raw.exec("BEGIN IMMEDIATE");
      withTriggersDropped(raw, ["write_attempts", "write_intents"], () => {
        assert.equal(Number(raw.prepare("DELETE FROM write_attempts WHERE id = ?").run(attempt.writeAttemptId).changes), 1);
        assert.equal(Number(raw.prepare("DELETE FROM write_intents WHERE id = ?").run(intent.writeIntentId).changes), 1);
      });
      raw.exec("COMMIT");
      assert.deepEqual(await readCounts(), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    }
  } finally { await f.close(); }
});

it("admits four canaries through signed-in dry-run Start and withholds private inputs", async () => {
  const f = await startAdmissionFixture();
  try {
    const root = f.profile.workspace;
    const sharedPath = join(root, "config", "test-data.json"), localPath = join(root, "config", "test-data.local.json");
    mkdirSync(dirname(sharedPath), { recursive: true });
    const sample = "tests/support/fixtures/documents/synthetic-sample.pdf";
    mkdirSync(dirname(join(root, sample)), { recursive: true });
    copyFileSync(sample, join(root, sample));
    copyFileSync("config/test-data.json", sharedPath);
    writeFileSync(localPath, "{malformed", { mode: 0o600 });
    const request = (workflowId: string, testSubject: string, submission: unknown, extra = {}) =>
      f.post("start-plans", { workflowId, testSubject, dryRun: true, submissions: [submission], ...extra });
    const pending = await request("work-study", "work-study-canary", { effectiveDate: "01/02/2026" });
    assert.equal(pending.status, 409);
    assert.match(await pending.text(), /registry says pending/u);
    const real = await request("work-study", "work-study-canary", { effectiveDate: "01/02/2026" }, { dryRun: false });
    assert.equal(real.status, 409);
    assert.match(await real.text(), /requires one new dry-run submission/u);
    const deferred = await request("crm-doc-download", "crm-doc-download-canary", {});
    assert.equal(deferred.status, 409);
    assert.match(await deferred.text(), /has no transaction node/u);

    const db = f.context.database;
    const workbooks = createWorkbookLibraryService({ repository: db.authority.workbooks, clock: f.clock, sync: unexpectedWorkbookSync });
    const makeReference = (typeId: string, fields: readonly string[], keyFieldId: string,
      { sheet, values, extraSheets = [] }: { sheet: string; values: readonly string[]; extraSheets?: readonly string[] }) => {
      workbooks.putType({ id: typeId, name: typeId, keyFieldId, fields: [...fields], defaultWorkbookId: null });
      const record = workbooks.create({ name: typeId, themes: [], hasFormulas: false, sheets: [sheet, ...extraSheets].map(name => ({
        id: name, name, width: fields.length, hidden: [], headerRow: 1,
        columnBindings: fields.map((fieldId, index) => ({ id: fieldId, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" })),
        rows: [{ id: "header", cells: fields.map(value => ({ value })) },
          { id: `${name}-private-row`, cells: values.map(value => ({ value })) }],
      })) });
      workbooks.operatorOperation(record.libraryId, randomUUID(), { kind: "metadata", expectedVersion: record.version, metadata: { typeId, sharePoint: null } });
      return { entry: 1, libraryId: record.libraryId, sheetId: sheet, expectedVersion: workbooks.read(record.libraryId).version };
    };
    const workStudyEid = "10000002", email = "canary-roster@example.test";
    const rosterName = "Synthetic Canary";
    const rosterFields = [...ONBOARDING_ROSTER_FIELDS];
    const roster = makeReference(ONBOARDING_ROSTER_TYPE_ID, rosterFields, "email", { sheet: "private-roster",
      values: rosterFields.map(field => field === "email" ? email : field === "fullName" ? rosterName : "") });
    const onboardingCheck = { ...makeReference(REFERENCE_CHECK_ID, ["email"], "email", { sheet: "Extra check", values: [email] }), typeId: REFERENCE_CHECK_ID };
    const contact = makeReference("ocr-roster", ["eid", "fullName"], "eid", { sheet: "private-contact", values: ["10000001", "Synthetic Contact"] });
    const historyFields = [...I9_CHECK_REFERENCE.fields], historyValues = ["10000001", "000012345", "2026-01-01", "TER"];
    const history = makeReference(I9_CHECK_REFERENCE.typeId, historyFields, "eid", { sheet: "Sheet 1", values: historyValues, extraSheets: ["Archive"] });
    const unverifiedHistory = makeReference(I9_CHECK_REFERENCE.typeId, historyFields, "eid", { sheet: "Unverified", values: historyValues });
    const activeHistory = history;
    const archive = { ...activeHistory, sheetId: "Archive", typeId: I9_CHECK_REFERENCE.typeId };
    const referenceWorkbookPath = join(root, "canary-private-history.xlsx");
    const historyWorkbook = workbooks.read(history.libraryId).workbook;
    writeFileSync(referenceWorkbookPath, new Uint8Array(await writeWorkbookXlsx(historyWorkbook)));
    const contactPath = join(root, "canary-private-contact.pdf"), packetPath = join(root, "canary-private-packet.pdf");
    copyFileSync(sample, contactPath); copyFileSync(sample, packetPath);
    const rowId = `${roster.sheetId}-private-row`;
    const values = {
      emergencyContactCanaryPdf: contactPath, onboardingCanaryRosterRow: { libraryId: roster.libraryId, expectedVersion: roster.expectedVersion, sheetId: roster.sheetId, rowId },
      workStudyCanaryEid: workStudyEid, i9CheckCanaryPdf: packetPath, i9CheckCanaryActionHistory: referenceWorkbookPath,
    };
    const shared = JSON.parse(readFileSync(sharedPath, "utf8")) as { subjects: { targets: { label: string; availability: { state: string } }[] } };
    for (const target of shared.subjects.targets) if (target.label !== "crm-doc-download-canary" && target.availability.state === "pending")
      target.availability.state = "available";
    writeFileSync(sharedPath, JSON.stringify(shared));
    writeFileSync(localPath, JSON.stringify({ schemaVersion: 1, files: {}, inputs: Object.fromEntries(Object.entries(values).map(([name, value]) =>
      [name, { value, valueId: randomUUID(), updatedAt: f.clock.now().toISOString() }])) }));

    const i9Choices = { asOf: "2026-01-02", reviewerName: "Fixture Reviewer" };
    const extraHistory = await request("i9-check-start", "i9-check-canary", i9Choices, {
      workbookReferences: [history, { ...unverifiedHistory, typeId: I9_CHECK_REFERENCE.typeId }],
    });
    assert.equal(extraHistory.status, 409);
    assert.match(await extraHistory.text(), /does not match the private source/u);

    const start = async (plan: ReturnType<typeof StartPlanWireSchema.parse>) => {
      const command = { commandId: randomUUID(), family: "start", type: "start-run", source: "run-start",
        requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
        target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints };
      const result = CommandResultSchema.parse(await (await f.post("commands", command)).json());
      assert.equal(result.state, "applied");
      const run = db.authority.runs.get(singleAppliedRunId(result));
      assert.ok(run);
      return run;
    };
    const cancel = async (run: Awaited<ReturnType<typeof start>>) => {
      const cancellation = await f.post("commands", { commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
        requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(), target: { runId: run.envelope.runId, expectedVersion: run.version } });
      assert.equal(CommandResultSchema.parse(await cancellation.json()).state, "applied");
      const cancelled = db.authority.runs.get(run.envelope.runId);
      assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
      return cancelled;
    };
    let expectedSpawns = 0;
    for (const [workflow, label, submission, refs, expectedField] of [
      ["work-study", "work-study-canary", { effectiveDate: "01/02/2026" }, [], "emplId"],
      ["onboarding", "onboarding-canary", { mode: "new-hire" }, [onboardingCheck], "email"],
      ["emergency-contact", "emergency-contact-canary", { extractWithOcr: false, onbaseFiling: "skip" }, [contact], "document"],
      ["i9-check-start", "i9-check-canary", i9Choices, [history, archive], "documents"],
      ["i9-check-start", "i9-check-canary", i9Choices, [{ ...activeHistory, typeId: I9_CHECK_REFERENCE.typeId }], "documents"],
    ] as const) {
      const previousRuns = db.authority.runs.listByWorkflow(workflow);
      const response = await request(workflow, label, submission, { workbookReferences: refs });
      const body = await response.text();
      assert.equal(response.status, 200, body);
      const plan = StartPlanWireSchema.parse(JSON.parse(body));
      assert.deepEqual(plan.refused, []);
      assert.equal(plan.planned.length, 1);
      const assertProtectedPlan = () => {
        const uploaded = expectedField === "document" || expectedField === "documents";
        assert.equal(plan.planned[0].title, uploaded ? `${label}.pdf` : "Protected test subject");
        assert.equal(plan.planned[0].outputs, undefined);
        for (const privateValue of [workStudyEid, email, contactPath, packetPath, referenceWorkbookPath, roster.libraryId, rowId])
          assert.equal(body.includes(privateValue), false, "Start exposed a private input");
        const entry = db.authority.startPlans.get(plan.startPlanId)?.planned[0];
        assert.ok(entry);
        assert.equal(entry.input.protectedBindings?.[0]?.inputPath, uploaded ? undefined : expectedField);
        assert.ok(Object.hasOwn(entry.input.value as object, expectedField));
        return { uploaded, entry };
      };
      const { uploaded, entry } = assertProtectedPlan();
      if (workflow === "work-study") {
        const matchKeyFor = async (effectiveDate: string) => {
          const response = await request(workflow, label, { effectiveDate });
          assert.equal(response.status, 200);
          const other = StartPlanWireSchema.parse(await response.json());
          assert.equal(other.planned.length, 1, JSON.stringify(other.refused));
          assert.equal(other.planned[0].matchKey.includes(workStudyEid), false);
          return other.planned[0].matchKey;
        };
        assert.equal(await matchKeyFor("01/02/2026"), plan.planned[0].matchKey);
        assert.notEqual(await matchKeyFor("01/03/2026"), plan.planned[0].matchKey);
      }
      const assertUploadSources = () => {
        if (expectedField === "documents") {
          const sheets = (entry.workbookReferences ?? []).map(reference => {
            const { snapshot } = parseRunWorkbookReference(reference);
            assert.equal(snapshot.version, history.expectedVersion);
            return snapshot.worksheets[0].sheetId;
          });
          assert.deepEqual(sheets, refs.map(ref => ref.sheetId));
        }
        if (uploaded) {
          const input = entry.input.value as { document?: { id: string }; documents?: { document: { id: string } }[] };
          const artifact = input.document ?? input.documents?.[0]?.document;
          assert.ok(artifact);
          assert.equal(db.authority.ocrReviews.source(artifact.id)?.artifact.id, artifact.id);
        }
      };
      assertUploadSources();
      assert.deepEqual(db.authority.runs.listByWorkflow(workflow), previousRuns);
      if (uploaded && previousRuns.length === 0) {
        const checkUploadRerun = async () => {
          const run = await start(plan);
          expectedSpawns += 1;
          await vi.waitFor(() => assert.equal(f.startupFaults().length, expectedSpawns));
          const cancelled = await cancel(run);
          const module = workflowModuleOf(workflow);
          assert.ok(module);
          const selectedStepKeys = module.descriptor.timeline.map(step => step.key);
          const rerunRequest = { workflowId: workflow, submissions: [cancelled.input.raw], workbookReferences: refs, selectedStepKeys,
            rerunSource: { runId: cancelled.envelope.runId, expectedVersion: cancelled.version, intent: "rerun", selectedStepKeys } };
          const live = await f.post("start-plans", { ...rerunRequest, dryRun: false });
          assert.equal(live.status, 409);
          assert.match(await live.text(), /test subject can only be rerun as a dry run/u);
          if (workflow === "i9-check-start") {
            const changed = await f.post("start-plans", { ...rerunRequest, dryRun: true, workbookReferences: [history, unverifiedHistory] });
            assert.equal(changed.status, 409);
            assert.match(await changed.text(), /keeps the original workbook references/u);
            const prior = I9CheckStartInput.parse(cancelled.input.raw);
            const replaced = await f.post("start-plans", { ...rerunRequest, dryRun: true, submissions: [{ ...prior,
              documents: [{ ...prior.documents[0], readingId: randomUUID() }],
            }] });
            assert.equal(replaced.status, 409);
            assert.match(await replaced.text(), /keeps the original PDF inputs/u);
          }
          const dry = await f.post("start-plans", { ...rerunRequest, dryRun: true });
          const dryBody = await dry.text();
          assert.equal(dry.status, 200, dryBody);
          const replan = StartPlanWireSchema.parse(JSON.parse(dryBody));
          assert.equal(replan.planned.length, 1);
          assert.equal(db.authority.startPlans.get(replan.startPlanId)?.testSubject, label);
        };
        await checkUploadRerun();
      }
      if (workflow === "onboarding") {
        const checkInterruptedOnboarding = async () => {
          const run = await start(plan);
          assert.ok(run.input.workbookReferences?.[0]);
          const held = parseRunWorkbookReference(run.input.workbookReferences[0]);
          const [check] = run.input.workbookReferences.slice(1).map(parseRunWorkbookReference);
          assert.ok(check);
          assert.equal(check.request.typeId, REFERENCE_CHECK_ID);
          assert.equal(check.snapshot.libraryId, onboardingCheck.libraryId);
          assert.deepEqual("selectedRow" in held.request ? held.request.selectedRow : undefined, { sheetId: roster.sheetId, rowId });
          assert.equal(held.snapshot.libraryId, roster.libraryId);
          assert.equal(held.snapshot.version, roster.expectedVersion);
          expectedSpawns += 1;
          await vi.waitFor(() => assert.equal(f.startupFaults().length, expectedSpawns));
          const [slot] = db.authority.workerSlots.active(workflow);
          assert.ok(slot);
          const endedAt = f.clock.now().toISOString();
          const claimed = db.authority.runs.claimNext({ workflow, workerId: slot.workerId, now: endedAt });
          assert.ok(claimed.state === "claimed");
          assert.equal(claimed.run.envelope.runId, run.envelope.runId);
          const interrupted = db.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: claimed.run.version,
            now: endedAt, claim: { workerId: slot.workerId, claimGeneration: claimed.run.claimGeneration },
            lifecycle: { state: "terminal", outcome: "interrupted", endedAt },
          });
          assert.ok(interrupted.state === "applied");
          const settled = interrupted.run;
          const origin = `http://127.0.0.1:${String(f.dashboard.port)}`;
          const rerun = await fetch(`${origin}/api/v1/runs/${settled.envelope.runId}/rerun-values?expectedVersion=${String(settled.version)}`, { headers: { origin } });
          assert.equal(rerun.status, 200);
          const rerunBody = await rerun.text();
          const result = RerunValuesResponseSchema.parse(JSON.parse(rerunBody));
          assert.equal(result.state, "available");
          assert.equal(result.snapshot.source.outcome, "interrupted");
          assert.deepEqual(result.snapshot.sourceInput, { state: "unavailable", reason: "protected" });
          assert.equal(result.snapshot.spreadsheets, undefined);
          const selectedStepKeys = result.snapshot.steps.map(step => step.key);
          const replanned = await f.post("start-plans", { workflowId: workflow, dryRun: true, submissions: [], selectedStepKeys,
            rerunSource: { runId: settled.envelope.runId, expectedVersion: settled.version, intent: "rerun", selectedStepKeys },
          });
          const replanBody = await replanned.text();
          assert.equal(replanned.status, 200, replanBody);
          const replan = StartPlanWireSchema.parse(JSON.parse(replanBody));
          assert.equal(replan.planned.length, 1);
          assert.equal(replan.planned[0].workbookReferences, undefined);
          assert.deepEqual(db.authority.startPlans.get(replan.startPlanId)?.planned[0]?.workbookReferences, run.input.workbookReferences);
          for (const privateValue of [email, roster.libraryId, roster.sheetId, rowId]) {
            assert.equal(rerunBody.includes(JSON.stringify(privateValue)), false, "Rerun exposed a private input");
            assert.equal(replanBody.includes(JSON.stringify(privateValue)), false, "Interrupted replan exposed a private input");
          }
          const continued = await start(replan);
          expectedSpawns += 1;
          await vi.waitFor(() => assert.equal(f.startupFaults().length, expectedSpawns));
          const cancelled = await cancel(continued);
          const receiptResponse = await fetch(`${origin}/api/v1/runs/${cancelled.envelope.runId}/receipt`, { headers: { origin } });
          const receiptBody = await receiptResponse.text();
          assert.equal(receiptResponse.status, 200, receiptBody);
          const receipt = RunDetailSectionResponseSchema.parse(JSON.parse(receiptBody));
          assert.ok(receipt.section === "receipt" && receipt.payload.state === "available");
          for (const field of ["email", "workbookId", "sheetId", "rowId", "legalName"]) {
            assert.ok(receipt.payload.value.input.some(fact => fact.field === field && fact.state === "satisfied" && fact.value.state === "redacted"));
          }
          for (const privateValue of [email, roster.libraryId, roster.sheetId, rowId, rosterName]) {
            assert.equal(receiptBody.includes(privateValue), false, "Receipt exposed a private roster value");
          }
        };
        await checkInterruptedOnboarding();
      }
    }
    assert.equal(f.spawns(), 4);
  } finally { await f.close(); }
});
