import * as workflow from "../../../src/workflow-kit/workflow.js";
import * as continuation from "../../../src/backend/storage/sqlite/run-continuation.js";
import { UcpathHireProofSchema } from "../../../src/models/ui/ucpath-hire.js";
import { TransactionOutcomeSchema } from "../../../src/rules/write-safety/write-safety.js";
import assert from "node:assert/strict";
import { referenceCheckLines } from "../../support/helpers/backend/reference-check-lines.js";
import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, describe, it, vi } from "vitest";
import { parseRunWorkbookReference } from "../../../src/models/dashboard/workbooks.js";
import { buildRunDetail, type RunDetailQueryDeps } from "../../../src/backend/runs/queries/run-detail.js";
import { createOperatorProjection, createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/operator.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { buildRunGate } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { GateDecisionWireSchema } from "../../../src/models/dashboard/run-detail.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { REFERENCE_CHECK_ID, ReferenceReviewSchema } from "../../../src/models/processing/workbooks/reference-fields.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { OnboardingResultSchema } from "../../../src/models/workflows/onboarding/result.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { EidSchema, FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "../../../src/workflows/onboarding/workflow.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";
import { CANCEL_ROW_ACTION } from "../../support/helpers/backend/reference-check-write-world.js";
import { i9LookupModule } from "../../support/helpers/registered-workflows.js";
import { boundProfileAdmission } from "../../support/helpers/admission-fixture.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";

let world: ReturnType<typeof createOnboardingRunWorld>;
beforeEach(() => { world = createOnboardingRunWorld(); });
const closeLogs: (() => void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  try { for (const close of closeLogs.splice(0)) close(); }
  finally {
    await world.cleanup();
    await world.close();
  }
});
const signal = () => new AbortController().signal;
const { descriptor } = compileWorkflow(onboardingWorkflow);
const PERSON = { emplId: EidSchema.parse("10800000"), name: "Hire, Fixture" };
const ROW_ONLY_NAME = "Zebedee Quillfeather";

async function fixture(options: { dryRun?: boolean; mode?: "new-hire" | "rehire"; newHireReceiptEid?: typeof PERSON.emplId } = {}) {
  const mode = options.mode ?? "rehire";
  const h = await world.executionFixture(false, { match: "unique", selectedRow: true, mode, ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
    ...(options.newHireReceiptEid === undefined ? {} : { newHireReceiptEid: options.newHireReceiptEid }),
    ...(mode === "rehire" ? { personMatch: { hits: [PERSON], confirmed: [PERSON], dropped: [] } } : {}) });
  const logs = bindFixtureLogFiles(h.database, { path: h.profilePath, stateRoot: h.stateRoot, admission: boundProfileAdmission(h.profilePath) });
  closeLogs.push(logs.close);
  const timeline = { ...h.database.authority.timelineEvents, ...logs.reader };
  const current = (run: RunRecord) => { const stored = h.database.authority.runs.get(run.envelope.runId); assert.ok(stored); return stored; };
  const holding = () => h.checkSheet("Fall roster", "Hires", ["email", "fullName"], [["other@example.test", "Blair Example"], [h.key.toUpperCase(), "Fixture Hire"]]);
  const missing = () => h.checkSheet("Badge list", "Issued", ["email"], [["other@example.test"]]);
  const renamed = () => h.checkSheet("Fall roster", "Hires", ["fullName", "email"], [[ROW_ONLY_NAME, h.key]]);
  const start = (picks: readonly ReturnType<typeof holding>[]) => h.start(picks.length === 0 ? h.request : h.withChecks(picks));
  const reviewThenRun = async (root: RunRecord) => {
    let review = await h.rawExecution.execute(root, signal());
    if (mode === "new-hire" && root.input.workbookReferences?.some(bound => parseRunWorkbookReference(bound).request.typeId === REFERENCE_CHECK_ID)) {
      const child = h.database.authority.runs.listChildren(root.envelope.runId).find(run => run.envelope.workflow === "i9-lookup");
      assert.ok(child?.lifecycle.state === "parked-gate" && child.lifecycle.gateId === "reference-field-review-start");
      assert.match(card(child).context ?? "", /Employee ID is unavailable/u);
      assert.deepEqual(checkLines(child), ["Reference not checked: no Employee ID"]);
      assert.equal(continueReference(child).state, "applied");
      review = await h.rawExecution.execute(current(root), signal());
    }
    assert.ok(review.run?.lifecycle.state === "parked-gate" && review.run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE,
      JSON.stringify(h.database.authority.failures.listByRun(root.envelope.runId)));
    const decision = mode === "rehire" ? { decision: "existing-person" as const, emplId: PERSON.emplId, confirmedBy: "person-org" as const }
      : { decision: "new-hire" as const, ruledOut: [] };
    assert.equal(h.approve(root, decision).state, "applied");
    const next = await h.rawExecution.execute(current(root), signal());
    assert.ok(next.run);
    return next.run;
  };
  const events = (run: RunRecord) => timeline.page({ runId: run.envelope.runId });
  const checkLines = (run: RunRecord) => referenceCheckLines(events(run));
  const nodeSpans = (run: RunRecord, nodeId: string) => events(run).flatMap(event => event.payload.kind === "span" && event.payload.event.t === "span.ended"
    && event.payload.event.spanPath.includes(`/${nodeId}#`) ? [[event.payload.event.outcome, "notRunReason" in event.payload.event ? event.payload.event.notRunReason : undefined]] : []);
  const commits = () => h.hire.events.filter(event => event === "commit:hire").length + h.i9.events.filter(event => event.startsWith("commit:")).length;
  const reader = testRunService(h.database, h.clock);
  const gateDeps = { runReader: reader, authority: {
    getRun: (runId: string) => h.database.authority.runs.get(runId),
    listGateResults: (runId: string) => h.database.authority.gateResults.listByRun(runId),
  },
    projection: { queueSurface: () => ({ actions: [CANCEL_ROW_ACTION] }) },
    canonical: { reader, database: h.database, descriptors: { resolve: (id: string) => id === descriptor.id ? descriptor
      : id === i9LookupModule.descriptor.id ? i9LookupModule.descriptor : undefined } } } as unknown as RunDetailQueryDeps;
  const card = (run: RunRecord) => {
    const parked = current(run);
    const gate = GateDecisionWireSchema.parse(buildRunGate(gateDeps, parked.envelope.runId, undefined, parked));
    assert.ok(gate.state === "open" && gate.decision !== undefined);
    return gate.decision;
  };
  const cancel = (run: RunRecord) => h.rawExecution.kernel.execute(CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(),
    requestedBy: "local-operator", source: "queue-row", family: "run", type: "cancel", target: { runId: run.envelope.runId, expectedVersion: current(run).version } }));
  const result = (run: RunRecord) => OnboardingResultSchema.parse(h.database.authority.runResults.get(run.envelope.runId)?.result.value);
  const continueReference = (run: RunRecord) => {
    const parked = current(run);
    assert.ok(parked.lifecycle.state === "parked-gate");
    return h.rawExecution.kernel.execute(CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "gate", type: "resolve-gate",
      target: { runId: run.envelope.runId, gateId: parked.lifecycle.gateId, expectedVersion: parked.version },
      payload: { result: { schemaHash: deriveSchemaHash(ReferenceReviewSchema, "output"), value: { decision: "continue" } } } }));
  };
  return { ...h, current, holding, missing, renamed, start, reviewThenRun, events, checkLines, nodeSpans, commits, card, cancel, result, continueReference, timeline };
}

describe("Onboarding reference spreadsheet check", () => {
  it("skips the check with only the required roster picked and files as before", async () => {
    const f = await fixture({ mode: "new-hire" }), root = f.start([]);
    const done = await f.reviewThenRun(root);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done.lifecycle));
    assert.deepEqual(f.database.authority.runs.listChildren(root.envelope.runId).map(run => run.envelope.workflow), ["i9-lookup"]);
    assert.deepEqual(f.nodeSpans(root, "reference-fields-start"), [["skipped", "condition-false"], ["skipped", "condition-false"]]);
    assert.deepEqual(f.nodeSpans(root, "reference-field-review-write-plan"), [["skipped", "condition-false"]]);
    assert.deepEqual(f.checkLines(root), []);
    assert.equal(f.commits(), 3);
    assert.equal(f.hire.events.filter(event => event === "commit:hire").length, 1);
    assert.equal(f.result(root).state, "filed");
  });

  it("onboarding/reference-check — files without asking when the extra spreadsheet holds the reviewed employee", async () => {
    const f = await fixture({ mode: "new-hire" }), root = f.start([f.holding()]);
    const done = await f.reviewThenRun(root);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done.lifecycle));
    assert.deepEqual(f.checkLines(root), ["Hires, row 3: Email matches", "Hires, row 3: Legal name matches"]);
    assert.deepEqual(f.nodeSpans(root, "reference-field-review-write-plan"), [["skipped", "condition-false"]]);
    assert.equal(f.commits(), 3);
    assert.equal(f.hire.events.filter(event => event === "commit:hire").length, 1);
  });

  it("logs a missing email and files once after hire review", async () => {
    const f = await fixture({ mode: "new-hire" }), root = f.start([f.missing()]);
    const done = await f.reviewThenRun(root);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done.lifecycle));
    assert.deepEqual(f.checkLines(root), ["Not in Issued"]);
    assert.equal(f.commits(), 3);
    assert.equal(f.hire.events.filter(event => event === "commit:hire").length, 1);
    assert.equal(f.result(root).state, "filed");
  });

  it("shows both names before hire review, keeps the row value out of Logs, and Cancel run saves nothing", async () => {
    const f = await fixture(), root = f.start([f.renamed()]);
    const parked = (await f.rawExecution.execute(root, signal())).run;
    assert.ok(parked?.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === "reference-field-review-crm-source");
    const reader = testRunService(f.database, f.clock);
    const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
    const projection = createOperatorProjection({ database: f.database, timeline: f.timeline, stateRoot: f.stateRoot, clock: f.clock, reader, appVersion: "0.1.0",
      descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority), descriptors });
    projection.ingestFromTimeline();
    const detail = buildRunDetail(createOperatorRunDetail({ database: f.database, timeline: f.timeline, stateRoot: f.stateRoot, projection, runReader: reader,
      canonical: { database: f.database, reader, descriptors } }), root.envelope.runId);
    const steps = detail.timeline.steps;
    assert.ok(steps);
    assert.ok(steps.every(step => step.key !== "reference-check"));
    const crm = steps.find(step => step.key === "crm-data");
    assert.ok(crm);
    assert.equal(crm.state, "blocked");
    assert.deepEqual(crm.members.filter(member => member.nodeId?.startsWith("reference-fields-"))
      .map(member => [member.nodeId, member.label, member.additionalNodeIds, member.state]), [
      ["reference-fields-start", "Check reference spreadsheets: Read and validate hire data", undefined, "done"],
      ["reference-fields-crm-source", "Check reference spreadsheets: Read CRM hire data", undefined, "done"],
      ["reference-fields-hire-plan", "Check reference spreadsheets: Validate hire data", undefined, "pending"],
    ]);
    assert.deepEqual(steps.flatMap(step => step.members.filter(member => member.nodeId?.startsWith("reference-field-review-"))
      .map(member => [step.key, member.nodeId, member.state])), [
      ["crm-data", "reference-field-review-start", "skipped"],
      ["crm-data", "reference-field-review-crm-source", "blocked"],
    ]);
    assert.equal(detail.timeline.events.find(event => event.native?.nodeId === "reference-field-review-crm-source")?.categoryKey, "crm-data");
    const pipeline = projection.queueSurface(root.envelope.runId)?.pipeline;
    assert.ok(pipeline);
    assert.ok(pipeline.every(step => step.id !== "reference-check"));
    assert.equal(pipeline.find(step => step.id === "crm-data")?.state, "blocked");
    assert.equal(f.commits(), 0);
    const decision = f.card(root);
    assert.deepEqual(decision.options.map(option => [option.id, option.label, option.send.via]), [["continue", "Continue anyway", "gate-arm"], ["cancel-run", "Cancel run", "row-action"]]);
    const { title, spreadsheetDifferences } = decision;
    assert.deepEqual(
      { title, spreadsheetDifferences },
      { title: "Legal name differs from the spreadsheet",
        spreadsheetDifferences: [{ source: "Fall roster › Hires, row 2", rows: [{ label: "Legal name", run: "Fixture Hire", spreadsheet: ROW_ONLY_NAME }] }] },
    );
    assert.equal(JSON.stringify(f.events(root)).includes(ROW_ONLY_NAME), false);

    assert.equal(f.cancel(root).state, "applied");
    const cancelled = f.current(root);
    assert.ok(cancelled.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
    assert.equal(f.commits(), 0);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(root.envelope.runId), []);
    assert.deepEqual(f.repository.runOperations(root.envelope.runId), []);
  });

  it("continues a dry run with a missing row and records its line", async () => {
    const f = await fixture({ dryRun: true }), root = f.start([f.missing()]);
    const done = await f.reviewThenRun(root);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(f.database.authority.failures.listByRun(root.envelope.runId)));
    assert.deepEqual(f.checkLines(root), ["Not in Issued"]);
    assert.deepEqual(f.nodeSpans(root, "reference-field-review-write-plan"), [["skipped", "condition-false"]]);
    assert.equal(f.commits(), 0);
  });

  it("matches a native worksheet DOB and reviews a differing confirmed Employee ID before refusing an unprovable concurrent hire", async () => {
    const f = await fixture();
    const root = f.start([f.checkSheet("Reference roster", "Hires", ["email", "dob", "eid"],
      [[f.key, new Date("2000-01-14T00:00:00.000Z"), "10000009"]])]);
    const parked = (await f.rawExecution.execute(root, signal())).run;
    assert.ok(parked?.lifecycle.state === "parked-gate");
    assert.equal(parked.lifecycle.gateId, "reference-field-review-ucpath-source");
    assert.ok(f.checkLines(root).includes("Hires, row 2: Date of Birth matches"));
    assert.equal(f.commits(), 0);
    const { title, spreadsheetDifferences } = f.card(root);
    assert.deepEqual(
      { title, spreadsheetDifferences },
      { title: "Employee ID differs from the spreadsheet",
        spreadsheetDifferences: [{ source: "Reference roster › Hires, row 2", rows: [{ label: "Employee ID", run: PERSON.emplId, spreadsheet: "10000009" }] }] },
    );
    assert.equal(f.continueReference(root).state, "applied");
    const done = await f.reviewThenRun(f.current(root));
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "failed");
    assert.equal(f.database.authority.failures.listByRun(root.envelope.runId)[0]?.code, "UCPATH_CONCURRENT_HIRE_UNVERIFIED");
    assert.equal(f.commits(), 0);
    assert.deepEqual(f.database.authority.writeIntents.countDryRunEvidenceByRun(root.envelope.runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    assert.deepEqual(f.repository.runOperations(root.envelope.runId), []);
  });

  it.each(["matching", "changed", "substituted"] as const)("checks a %s branch selection before resuming a dependent hire", async variant => {
    const f = await fixture({ mode: "new-hire", newHireReceiptEid: PERSON.emplId });
    const read = workflow.descriptorRuntimeNodes;
    const nodes = read(f.descriptor);
    const route = nodes.find(node => node.id === "i9-route");
    assert.ok(route?.kind === "branch");
    let changed = false;
    const routed = nodes.map(node => {
      if (node === route) return { ...route, choose: (scope: Parameters<typeof route.choose>[0]) => changed ? "existing" : route.choose(scope) };
      return node.id === "hire-create" ? { ...node, dependsOn: [...node.dependsOn, route.id] } : node;
    });
    vi.spyOn(workflow, "descriptorRuntimeNodes").mockImplementation(value => value === f.descriptor ? routed : read(value));
    const root = f.start([f.checkSheet("Reference roster", "Hires", ["email", "eid"], [[f.key, "10000009"]])]);
    const parked = await f.reviewThenRun(root);
    assert.ok(parked.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === "reference-field-review-hire-receipt");
    assert.equal(f.continueReference(root).state, "applied");
    const before = f.database.authority.writeIntents.listByRun(root.envelope.runId);
    const commits = f.commits();
    changed = variant === "changed";
    if (variant === "substituted") {
      const original = continuation.originalCheckpoint;
      vi.spyOn(continuation, "originalCheckpoint").mockImplementation((repositories, source, id, generation) => {
        if (id !== route.id) return original(repositories, source, id, generation);
        const row = original(repositories, source, "write-plan", generation);
        assert.ok(row);
        return { ...row, nodeId: route.id, output: { ...row.output, value: { selected: "create" } } };
      });
    }
    const refused = variant !== "matching";
    const resumed = (await f.rawExecution.execute(f.current(root), signal())).run;
    assert.ok(resumed?.lifecycle.state === "terminal");
    assert.equal(resumed.lifecycle.outcome, refused ? "failed" : "done");
    if (refused) assert.equal(f.database.authority.failures.listByRun(root.envelope.runId).at(-1)?.code, "RUN_CONTINUATION_REFUSED");
    assert.equal(f.commits(), commits);
    assert.deepEqual(f.database.authority.writeIntents.listByRun(root.envelope.runId), before);
    assert.equal(f.repository.runOperations(root.envelope.runId).length, refused ? 0 : 1);
  });

  it.each(["output-only substitution", "different durable receipt"] as const)("refuses %s on post-write reference review without resubmitting", async fault => {
    const f = await fixture({ mode: "new-hire", newHireReceiptEid: PERSON.emplId });
    const root = f.start([f.checkSheet("Reference roster", "Hires", ["email", "eid"], [[f.key, "10000009"]])]);
    const parked = await f.reviewThenRun(root);
    assert.ok(parked.lifecycle.state === "parked-gate" && parked.lifecycle.gateId === "reference-field-review-hire-receipt");
    assert.equal(f.continueReference(root).state, "applied");
    const intents = f.database.authority.writeIntents;
    const before = intents.listByRun(root.envelope.runId);
    const commits = f.commits();
    if (fault === "output-only substitution") {
      const read = continuation.originalCheckpoint;
      vi.spyOn(continuation, "originalCheckpoint").mockImplementation((...args) => {
        const row = read(...args);
        if (row?.nodeId !== "hire-create") return row;
        const outcome = TransactionOutcomeSchema.parse(row.output.value);
        const receipt = UcpathHireProofSchema.parse(outcome.proof.value);
        const output = { ...outcome.output, value: { receipt: { ...receipt, emplId: "10000009" } } };
        return { ...row, output: { ...row.output, value: { ...outcome, output } } };
      });
    } else {
      f.setRepositoryView(repositories => ({ ...repositories, writeIntents: { ...repositories.writeIntents,
        findByPermanentKey(system, key) {
          const intent = repositories.writeIntents.findByPermanentKey(system, key);
          if (intent?.status !== "committed" || intent.system !== "ucpath") return intent;
          const proof = UcpathHireProofSchema.parse(intent.completionProof.value);
          return { ...intent, completionProof: { ...intent.completionProof, value: { ...proof, emplId: "10000009" } } };
        },
      } }));
    }
    const resumed = (await f.rawExecution.execute(f.current(root), signal())).run;
    f.setRepositoryView(undefined);
    assert.ok(resumed?.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "failed");
    assert.equal(f.database.authority.failures.listByRun(root.envelope.runId).at(-1)?.code, "RUN_CONTINUATION_REFUSED");
    assert.equal(f.commits(), commits);
    assert.deepEqual(intents.listByRun(root.envelope.runId), before);
    assert.deepEqual(f.repository.runOperations(root.envelope.runId), []);
  });

  it("reviews the assigned Employee ID from the hire receipt and resumes without resubmitting", async () => {
    const f = await fixture({ mode: "new-hire", newHireReceiptEid: PERSON.emplId });
    const root = f.start([f.checkSheet("Reference roster", "Hires", ["email", "eid"], [[f.key, "10000009"]])]);
    const parked = await f.reviewThenRun(root);
    assert.ok(parked.lifecycle.state === "parked-gate", JSON.stringify({
      lifecycle: parked.lifecycle, failures: f.database.authority.failures.listByRun(root.envelope.runId), checks: f.checkLines(root),
    }));
    assert.equal(parked.lifecycle.gateId, "reference-field-review-hire-receipt");
    const { title, spreadsheetDifferences } = f.card(root);
    assert.deepEqual(
      { title, spreadsheetDifferences },
      { title: "Employee ID differs from the spreadsheet",
        spreadsheetDifferences: [{ source: "Reference roster › Hires, row 2", rows: [{ label: "Employee ID", run: PERSON.emplId, spreadsheet: "10000009" }] }] },
    );
    assert.deepEqual(f.repository.runOperations(root.envelope.runId), []);
    assert.equal(f.hire.events.filter(event => event === "commit:hire").length, 1);
    f.clock.advanceWall(60_000);
    assert.equal(f.continueReference(root).state, "applied");
    const done = (await f.rawExecution.execute(f.current(root), signal())).run;
    assert.ok(done?.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(f.database.authority.failures.listByRun(root.envelope.runId)));
    assert.equal(f.hire.events.filter(event => event === "commit:hire").length, 1);
    assert.equal(f.repository.runOperations(root.envelope.runId).length, 1);
  });

  it("checks a new hire by email without an Employee ID", async () => {
    const f = await fixture({ mode: "new-hire" }), root = f.start([f.holding()]);
    const done = await f.reviewThenRun(root);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done.lifecycle));
    assert.deepEqual(f.nodeSpans(root, "reference-fields-start"), [["done", undefined]]);
    assert.ok(f.checkLines(root).includes("Hires, row 3: Email matches"));
    assert.deepEqual(f.nodeSpans(root, "reference-field-review-write-plan"), [["skipped", "condition-false"]]);
    assert.equal(f.result(root).state, "filed");
  });
});
