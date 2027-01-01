import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dataOriginViewsOf } from "../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { stepProofModuleOf } from "../../../src/backend/app/registries/step-proof-modules.js";
import { buildRunGate } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { projectObservedOperatorFields } from "../../../src/backend/runs/queries/run-logs.js";
import { readRerunValues } from "../../../src/backend/runs/start/rerun-values.js";
import { readRunCheckpoint } from "../../../src/backend/storage/sqlite/run-continuation.js";
import { previewRerunWarnings } from "../../../src/backend/runs/start/rerun.js";
import { MatchIdentityOutputSchema } from "../../../src/models/workflows/separations/match-identity.js";
import { GateDecisionWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { runClaim, type RunRecord } from "../../../src/models/run/record.js";
import { projectFailureForOperator } from "../../../src/models/trust/failure.js";
import { separationsWorkflow } from "../../../src/workflows/separations/workflow.js";
import * as workflow from "../../../src/workflow-kit/workflow.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { createReferenceSeparationsSessions, KRONOS_DONE_BY_HAND, seedHypotheticalPendingSweep, type SeparationSessionOptions } from "../../support/helpers/separations-session-drivers.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { registeredModule, separationsDescriptor } from "../../support/helpers/registered-workflows.js";
import { parsePersonOrgGridRows, type PersonOrgSearchPageOutcome } from "../../../src/backend/systems/ucpath/driver/person-org-operation.js";
import { UCPATH_SMART_HR_DELETE_SELECTED_BUTTON, UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON, UcpathTerminationProofSchema } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { IsoInstantSchema, PositiveIntSchema, WriteIntentIdSchema } from "../../../src/rules/identity/ids.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { assertCommittedPendingSweep, COMPOSITION_DOCUMENT, COMPOSITION_EFFECTIVE_DATE, COMPOSITION_EID,
  COMPOSITION_NOW, COMPOSITION_RECEIPT, COMPOSITION_UCPATH_NAME } from "../../support/helpers/separations-composition-fixtures.js";
const operatorComments = "Termination eff 06/20/2026. Last Day Worked 06/12/2026. Kuali form #4444.";
const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);
const proof = stepProofModuleOf("separations-reference-check");
assert.ok(proof);
const { descriptor } = proof;
const INPUT = { emplId: "10000001", employeeName: "Lee, Jordan" };
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const ROW_ONLY_NAME = "Zebedee Quillfeather";
const START_GATE = "reference-field-review-start", APPROVAL_GATE = "reference-field-review-approval";
const nodes = workflow.descriptorRuntimeNodes(separationsDescriptor);
const node = (id: string) => {
  const found = nodes.find(candidate => String(candidate.id) === id);
  assert.ok(found, id);
  return found;
};
function upstreamOf(id: string): ReadonlySet<string> {
  const seen = new Set<string>();
  const visit = (next: string) => {
    for (const dependency of node(next).dependsOn.map(String)) if (!seen.has(dependency)) {
      seen.add(dependency);
      visit(dependency);
    }
  };
  visit(id);
  return seen;
}
async function fixture() {
  const f = await world.fixture(descriptor, sessionFactoryHarness({}));
  const holding = () => f.spreadsheet("Separations roster", "People", ["eid", "fullName"], [["10000009", "Blair Example"], [INPUT.emplId, "Jordan Lee"]]);
  const missing = () => f.spreadsheet("Badge list", "Issued", ["eid"], [["10000009"]]);
  const renamed = () => f.spreadsheet("Separations roster", "People", ["fullName", "eid"], [[ROW_ONLY_NAME, INPUT.emplId]]);
  const card = (run: RunRecord) => {
    const parked = f.current(run);
    const gate = GateDecisionWireSchema.parse(buildRunGate(f.gateDeps, parked.envelope.runId, undefined, parked));
    assert.ok(gate.state === "open" && gate.decision !== undefined);
    return gate.decision;
  };
  return { ...f, holding, missing, renamed, card };
}
describe("Separations reference spreadsheet check", () => {
  it("checks the document as it resolves and makes every write wait for the generated reference gate", () => {
    const keys = separationsDescriptor.timeline.map(step => step.key);
    assert.ok(keys.indexOf("reference-check") < keys.indexOf("identity-check"));
    assert.ok(upstreamOf("reference-fields-approval").has("approval"));
    const review = node(APPROVAL_GATE);
    assert.ok(review.kind === "gate" && review.resolvedBy === "operator");
    assert.deepEqual(review.when, { kind: "is-present", of: { from: "node", nodeId: "reference-fields-approval", path: "review" } });
    for (const write of nodes.filter(candidate => candidate.kind === "transaction")) {
      assert.ok(upstreamOf(String(write.id)).has(APPROVAL_GATE), `${String(write.id)} waits for the reference review`);
    }
    assert.equal(upstreamOf(APPROVAL_GATE).has("clear-pending"), false, "the review comes before the first write");
  });
  it("skips the check with no spreadsheet picked and asks nothing", async () => {
    const f = await fixture(), run = await f.execute(f.start(INPUT, []));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    assert.deepEqual(f.nodeSpans(run, "reference-fields-start"), [["skipped", "condition-false"]]);
    assert.deepEqual(f.nodeSpans(run, START_GATE), [["skipped", "condition-false"]]);
    assert.deepEqual(f.checkLines(run), []);
  });
  it("separations/reference-check — goes on without asking when the picked spreadsheet holds the person", async () => {
    const f = await fixture(), run = await f.execute(f.start(INPUT, [f.holding()]));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    assert.deepEqual(f.checkLines(run), ["People, row 3: Employee ID matches", "People, row 3: Legal name matches"]);
    assert.deepEqual(f.nodeSpans(run, START_GATE), [["skipped", "condition-false"]]);
  });
  it("separations-reference-check/reference-check — logs an absent row and continues", async () => {
    const f = await fixture(), done = await f.execute(f.start(INPUT, [f.missing()]));
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done");
    assert.deepEqual(f.checkLines(done), ["Not in Issued"]);
  });
  it("stops with the same card when the name differs, with the row value visible only in review, and Cancel run ends it", async () => {
    const f = await fixture(), started = f.start(INPUT, [f.renamed()]);
    assert.equal((await f.execute(started)).lifecycle.state, "parked-gate");
    const decision = f.card(started);
    assert.equal(decision.type, "review-before-write");
    assert.deepEqual(decision.options.map(option => [option.id, option.label, option.send.via]), [["continue", "Continue anyway", "gate-arm"], ["cancel-run", "Cancel run", "row-action"]]);
    const { title, spreadsheetDifferences } = decision;
    assert.deepEqual({ title, spreadsheetDifferences }, { title: "Legal name differs from the spreadsheet",
      spreadsheetDifferences: [{ source: "Separations roster › People, row 2", rows: [{ label: "Legal name", run: "Lee, Jordan", spreadsheet: ROW_ONLY_NAME }] }] },);
    assert.equal(JSON.stringify(f.events(started)).includes(ROW_ONLY_NAME), false);
    assert.equal(f.cancel(started).state, "applied");
    const cancelled = f.current(started);
    assert.ok(cancelled.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  });
  it("keeps the standalone proof's dry-run capability unchanged", async () => {
    const f = await fixture();
    assert.throws(() => f.start(INPUT, [f.missing()], true), /dry-run-unsupported/u);
  });
});
describe("Separations composition with a reference spreadsheet", () => {
  const REFERENCE_GATE = "reference-field-review-document", OMIT_KRONOS = [KRONOS_DONE_BY_HAND];
  async function composition(options: SeparationSessionOptions = {}) {
    const clock = manualClock(new Date(COMPOSITION_NOW));
    const { kuali, ucpath, jobDates, searches, sessionDrivers } = createReferenceSeparationsSessions(clock, options);
    const f = await world.fixture(separationsDescriptor, sessionFactoryHarness(sessionDrivers));
    const commits = () => [...kuali.events, ...ucpath.events].filter(event => event.startsWith("commit:"));
    const begin = (picks: Parameters<typeof f.start>[1], dryRun = false, stepOmissions: readonly { step: string; facts: Record<string, unknown> }[] = OMIT_KRONOS) =>
      f.start({ documentNumber: COMPOSITION_DOCUMENT }, picks, dryRun, { stepOmissions,
        selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => !stepOmissions.some(omitted => omitted.step === key)) });
    const writeIntents = (run: RunRecord) => f.database.authority.writeIntents.listByRun(run.envelope.runId);
    const holding = () => f.spreadsheet("Separations roster", "People", ["eid", "fullName"], [["10000009", "Blair Example"], [COMPOSITION_EID, COMPOSITION_UCPATH_NAME]]);
    const missing = () => f.spreadsheet("Badge list", "Issued", ["eid"], [["10000009"]]);
    const renamed = () => f.spreadsheet("Separations roster", "People", ["fullName", "eid"], [[ROW_ONLY_NAME, COMPOSITION_EID]]);
    const parkedAt = (run: RunRecord) => run.lifecycle.state === "parked-gate" ? String(run.lifecycle.gateId) : run.lifecycle.state;
    return { ...f, jobDates, commits, begin, writeIntents, holding, missing, renamed, parkedAt, searches, ucpath, kuali, systemClock: clock };
  }
  it.each(["", "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 2", "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 1 PLEASE REVIEW AND COMPLETE CHECKLIST - Task 2"])(
    "stops before UCPath when the checklist is %j", async instruction => {
      const c = await composition();
      c.kuali.checklist = instruction;
      const run = await c.execute(c.begin([]));
      assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
      assert.deepEqual(c.searches, []);
      assert.deepEqual(c.writeIntents(run), []);
      assert.deepEqual(c.commits(), []);
      assert.deepEqual(c.kuali.events.filter(event => event.startsWith("stage-finalization:")), []);
    },
  );
  it.each(["matching", "same job on an earlier date", "foreign", "missing", "mixed", "approved with stale", "wrong position", "wrong comments", "duplicate"])(
    "holds a %s pending filing before selection or submission", async variant => {
      const c = await composition();
      const exact = variant !== "foreign" && variant !== "missing";
      const row = { transactionId: COMPOSITION_RECEIPT, emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Pending" as const,
        startDate: exact && variant !== "same job on an earlier date" ? COMPOSITION_EFFECTIVE_DATE : "06/15/2026", displayedName: COMPOSITION_UCPATH_NAME };
      c.ucpath.rows.push(variant === "approved with stale" ? { ...row, approvalStatus: "Approved" } : row);
      const detail = { transactionId: row.transactionId, emplRecord: exact ? "0" : "1", positionNumber: variant === "wrong position" ? "40012346" : "40012345",
        comments: variant === "wrong comments" ? "Other request" : operatorComments, initiatorComments: operatorComments };
      if (variant !== "missing") c.ucpath.employmentRecords.push(detail);
      if (variant === "duplicate") c.ucpath.employmentRecords.push(detail);
      if (variant === "mixed" || variant === "approved with stale") {
        c.ucpath.rows.push({ ...row, transactionId: "T009000777", startDate: "06/15/2026" });
        c.ucpath.employmentRecords.push({ ...detail, transactionId: "T009000777", emplRecord: variant === "mixed" ? "1" : "0" });
      }
      const run = await c.execute(c.begin([]));
      assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
      assert.deepEqual(c.writeIntents(run), []);
      assert.deepEqual(c.commits(), []);
      const [failure] = c.database.authority.failures.listByRun(run.envelope.runId);
      assert.equal(failure?.nodeId, "clear-pending");
      assert.equal(projectFailureForOperator(failure, true).summary, "Review the pending terminations in UCPath, then start again.");
      assert.deepEqual(c.ucpath.events.filter(event => /^(select|stage):/u.test(event)), []);
      assert.deepEqual(c.kuali.events.filter(event => event.startsWith("stage-finalization:")), []);
    },
  );
  it.each(["same date", "other date", "pushed back", "after sweep"])("holds pending work at filing with %s", async variant => {
    let inserted = false;
    const c = await composition({ beforeScan: input => {
      if (inserted || input.effectiveDate === undefined) return;
      inserted = true;
      c.ucpath.rows.push({ transactionId: COMPOSITION_RECEIPT, emplId: COMPOSITION_EID, action: "TER",
        approvalStatus: variant === "pushed back" ? "Pushed Back" : "Pending", displayedName: COMPOSITION_UCPATH_NAME,
        startDate: variant === "same date" ? COMPOSITION_EFFECTIVE_DATE : "06/15/2026" });
      c.ucpath.employmentRecords.push({ transactionId: COMPOSITION_RECEIPT, emplRecord: "0", positionNumber: "40012345",
        comments: operatorComments, initiatorComments: operatorComments });
    } });
    const run = await c.execute(c.begin([], false, variant === "after sweep" ? OMIT_KRONOS : [...OMIT_KRONOS, { step: "pending-termination", facts: {} }]));
    const [failure] = c.database.authority.failures.listByRun(run.envelope.runId);
    assert.equal(failure?.nodeId, "file-termination");
    assert.equal(projectFailureForOperator(failure, true).summary, "Review the pending terminations in UCPath, then start again.");
    assert.deepEqual(c.commits(), []);
    assert.deepEqual(c.writeIntents(run), []);
  });
  const typedIdentity = (changes: Record<string, string> = {}) => [...OMIT_KRONOS, { step: "identity-check", facts: {
    emplId: COMPOSITION_EID, emplRecord: "0", department: "000412 - Housing/Dining/Hospitality", payrollTitleCode: "004921", payrollTitle: "STDT 2", ...changes,
  } }, { step: "identity-review", facts: { emplId: COMPOSITION_EID, ucpathName: COMPOSITION_UCPATH_NAME } }];
  it.each([["changed", OMIT_KRONOS], ["missing", OMIT_KRONOS], ["different title", typedIdentity({ payrollTitleCode: "004922" })],
    ["different department", typedIdentity({ department: "000413 - Housing/Dining/Hospitality" })], ["wrong record", typedIdentity({ emplRecord: "1" })], ["no employee", typedIdentity()],
  ] as const)("stops before filing when the same record has a %s position on the effective date", async (variant, omissions) => {
    const c = await composition({ missingEffectiveJob: variant === "missing" || variant === "no employee" });
    c.ucpath.effectivePosition = "40012346";
    const run = await c.execute(c.begin([], false, omissions));
    const [failure] = c.database.authority.failures.listByRun(run.envelope.runId);
    assert.equal(failure?.nodeId, variant === "no employee" ? "filing-job" : "file-termination");
    assert.equal(projectFailureForOperator(failure, true).summary, "Check the position for the selected UCPath job.");
    assert.deepEqual(c.commits(), []);
    assert.deepEqual(c.writeIntents(run), []);
    assert.equal(c.ucpath.staged, undefined);
  });
  it.each([["Pending", true], ["Pending", false], ["Pushed Back", true], ["Pushed Back", false]] as const)("holds an earlier unclassified %s action with sweep included %s", async (approvalStatus, sweep) => {
    const c = await composition();
    c.ucpath.rows.push({ transactionId: COMPOSITION_RECEIPT, emplId: COMPOSITION_EID, action: sweep ? "Terminate" : "TRMN",
      approvalStatus, displayedName: COMPOSITION_UCPATH_NAME, startDate: "06/15/2026" });
    const run = await c.execute(c.begin([], false, sweep ? OMIT_KRONOS : [...OMIT_KRONOS, { step: "pending-termination", facts: {} }]));
    const [failure] = c.database.authority.failures.listByRun(run.envelope.runId);
    assert.equal(failure?.nodeId, sweep ? "clear-pending" : "file-termination");
    assert.equal(projectFailureForOperator(failure, true).summary, "Review the pending terminations in UCPath, then start again.");
    assert.deepEqual(c.commits(), []);
    assert.deepEqual(c.writeIntents(run), []);
  });
  it("previews one manually selected filing with the effective position and no submit", async () => {
    const c = await composition();
    c.ucpath.effectivePosition = "40012346";
    const run = await c.execute(c.begin([], true, typedIdentity()));
    assert.deepEqual(c.nodeSpans(run, "job-summary"), [["skipped", "step-omitted"]]);
    assert.deepEqual(c.ucpath.events.filter(event => event.startsWith("stage:")), ["stage:06/20/2026"]);
    assert.equal(c.ucpath.staged?.positionNumber, "40012346");
    assert.equal(c.ucpath.staged?.typedJob?.hrStatus, "Active");
    assert.deepEqual(c.commits(), []);
    assert.deepEqual(c.writeIntents(run), []);
  });
  it("reads the manually selected job and verifies one filing through Task 1", async () => {
    const c = await composition();
    const run = await c.execute(c.begin([], false, typedIdentity()));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(run.lifecycle));
    assert.deepEqual(c.searches, []);
    assert.equal(c.nodeSpans(run, "job-summary").length, 1);
    assert.equal(c.ucpath.employmentRecords[0]?.positionNumber, "40012345");
    assert.equal(c.ucpath.rows[0]?.transactionId, COMPOSITION_RECEIPT);
    assert.deepEqual(c.commits(), ["commit:kuali.rrss-document.save-button", "commit:ucpath.smart-hr.save-and-submit-button"]);
  });
  it("leaves both systems unchanged when Kuali advances after the filing check", async () => {
    const c = await composition({ beforeKualiFinalization: () => {
      c.kuali.checklist = "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 2";
    } });
    c.ucpath.rows.push({ transactionId: COMPOSITION_RECEIPT, emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Approved",
      startDate: COMPOSITION_EFFECTIVE_DATE, displayedName: COMPOSITION_UCPATH_NAME });
    c.ucpath.employmentRecords.push({ transactionId: COMPOSITION_RECEIPT, emplRecord: "0", positionNumber: "40012345",
      comments: operatorComments, initiatorComments: operatorComments });
    const run = await c.execute(c.begin([]));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    assert.match(c.kuali.checklist, /Task 2/u);
    assert.deepEqual(c.kuali.events.filter(event => event.startsWith("stage-finalization:")), []);
    assert.deepEqual(c.writeIntents(run), []);
    assert.deepEqual(c.commits(), []);
  });
  it("stops before searching UCPath when the Kuali document has no Employee ID", async () => {
    const c = await composition({ documentEid: "" });
    const run = await c.execute(c.begin([], true));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    const [failure] = c.database.authority.failures.listByRun(run.envelope.runId);
    assert.equal(failure?.nodeId, "subject");
    assert.equal(failure.code, "EMPLOYEE_ID_ABSENT");
    assert.match(failure.summary, /Kuali document 4444.*Employee ID/u);
    assert.match(projectFailureForOperator(failure, true).summary, /The separation document has no Employee ID/u);
    assert.deepEqual(c.searches, []);
    assert.deepEqual(c.nodeSpans(run, "job-summary"), []);
    assert.deepEqual(c.writeIntents(run), []);
  });
  const unmatchedOutcomes: readonly PersonOrgSearchPageOutcome[] = [ { kind: "not-found", marker: "No matching values were found" },
    { kind: "grid", rows: parsePersonOrgGridRows([["10000009", "0", "Active", "SDCMP", "004921", "Fictional analyst", "Example", "Blair Example"],]) },
  ];
  it.each(unmatchedOutcomes)("stops before Job Summary when $kind has no exact Employee ID match", async searchOutcome => {
    const c = await composition({ searchOutcome });
    const run = await c.execute(c.begin([], true));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    const [failure] = c.database.authority.failures.listByRun(run.envelope.runId);
    assert.equal(failure?.nodeId, "subject");
    assert.equal(failure.code, "EMPLOYEE_ID_NO_MATCH");
    assert.match(failure.summary, /No UCPath person matched Employee ID ••••0000/u);
    const card = projectFailureForOperator(failure, true);
    assert.match(card.summary, /No UCPath person matches the Employee ID on the separation document/u);
    assert.ok(!JSON.stringify(card).includes(COMPOSITION_EID));
    assert.deepEqual(c.searches, [{ kind: "by-eid", emplId: COMPOSITION_EID }]);
    assert.deepEqual(c.nodeSpans(run, "job-summary"), []);
    assert.deepEqual(c.writeIntents(run), []);
    const origins = dataOriginViewsOf(registeredModule(separationsWorkflow));
    const searchedValues = c.events(run).flatMap(({ payload }) => {
      if (payload.kind !== "span" || payload.event.t !== "data.observed") return [];
      const event = payload.event;
      const origin = origins.find(candidate => candidate.nodeId === event.nodeId && candidate.taskId === event.taskId);
      return projectObservedOperatorFields(event, origin?.operatorFields).filter(field => field.label === "Searched Employee ID").map(field => field.value);
    });
    assert.deepEqual(searchedValues, [COMPOSITION_EID]);
  });
  it("logs the absent row and files each write once", async () => {
    const c = await composition(), started = c.begin([c.missing()]);
    const run = await c.execute(started);
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", c.parkedAt(run));
    assert.deepEqual(c.checkLines(run), ["Not in Issued"]);
    assert.deepEqual(c.commits(), ["commit:kuali.rrss-document.save-button", "commit:ucpath.smart-hr.save-and-submit-button"]);
    assert.ok(c.writeIntents(started).length > 0);
  });
  it("parks on a name difference, and Cancel run ends it with no write", async () => {
    const c = await composition(), started = c.begin([c.renamed()]);
    assert.equal(c.parkedAt(await c.execute(started)), REFERENCE_GATE);
    assert.equal(c.cancel(started).state, "applied");
    const cancelled = c.current(started);
    assert.ok(cancelled.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
    assert.deepEqual(c.commits(), []);
    assert.deepEqual(c.writeIntents(started), []);
  });
  it("continues a dry run with a missing row and records the Logs line", async () => {
    const c = await composition(), run = await c.execute(c.begin([c.missing()], true));
    assert.notEqual(c.parkedAt(run), REFERENCE_GATE);
    assert.deepEqual(c.nodeSpans(run, REFERENCE_GATE), [["skipped", "condition-false"]]);
    assert.deepEqual(c.checkLines(run), ["Not in Issued"]);
    assert.deepEqual(c.commits(), []);
  });
  it("resumes from stored state after Continue without asking on the same field again", async () => {
    const c = await composition(), started = c.begin([c.renamed()]);
    assert.equal(c.parkedAt(await c.execute(started)), REFERENCE_GATE);
    assert.deepEqual(c.commits(), []);
    assert.deepEqual(c.writeIntents(started), []);
    assert.equal(c.continueAnyway(started).state, "applied");
    const resumed = await c.execute(c.current(started));
    assert.ok(resumed.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "done", c.parkedAt(resumed));
    assert.equal(c.database.authority.gateResults.listByRun(started.envelope.runId).filter(result => String(result.gateId) === REFERENCE_GATE).length, 1);
    assert.deepEqual(c.commits(), ["commit:kuali.rrss-document.save-button", "commit:ucpath.smart-hr.save-and-submit-button"]);
  });
  it("does not park at the reference review when the picked spreadsheet holds the person", async () => {
    const c = await composition(), run = await c.execute(c.begin([c.holding()]));
    assert.notEqual(c.parkedAt(run), REFERENCE_GATE);
    assert.deepEqual(c.nodeSpans(run, REFERENCE_GATE), [["skipped", "condition-false"]]);
    assert.deepEqual(c.checkLines(run), ["People, row 3: Employee ID matches", "People, row 3: Legal name matches"]);
  });
  async function manualReceipt(typed: boolean) {
    const c = await composition();
    c.ucpath.rows.push({ transactionId: COMPOSITION_RECEIPT, emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Approved", startDate: "06/22/2026", displayedName: COMPOSITION_UCPATH_NAME });
    c.ucpath.employmentRecords.push({ transactionId: COMPOSITION_RECEIPT, emplRecord: "0", positionNumber: "40012345", comments: operatorComments, initiatorComments: operatorComments, });
    const run = await c.execute(c.begin([], false, [...(typed ? typedIdentity() : OMIT_KRONOS), { step: "pending-termination", facts: {} },
      { step: "ucpath-transaction", facts: { transactionNumber: COMPOSITION_RECEIPT, approvalStatus: "Approved", effectiveDate: "06/22/2026" } }]));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(run.lifecycle));
    assert.equal(c.jobDates.at(-1), "2026-06-22");
    assert.deepEqual(c.nodeSpans(run, "receipt-job").map(([outcome]) => outcome), ["done"]);
    assert.deepEqual(c.commits(), ["commit:kuali.rrss-document.save-button"]);
    assert.deepEqual(c.writeIntents(run).map(intent => intent.system), ["kuali"]);
    for (const skipped of ["pending-set", "clear-pending", "filing-job", "file-termination"]) assert.deepEqual(c.nodeSpans(run, skipped), [["skipped", "step-omitted"]], skipped);
    const receipt = c.database.authority.runCheckpoints.listByItem(separationsDescriptor.id, run.envelope.itemId).find(record => record.nodeId === "receipt");
    assert.equal((receipt?.output.value as { effectiveDate?: string } | undefined)?.effectiveDate, "06/22/2026", "the receipt carries the typed filing date, not the plan's 06/20/2026");
  }
  it("sends no UCPath write when its form actions were done by hand, and records the typed receipt", () => manualReceipt(false));
  it("verifies a manual receipt after manual identity before the only Kuali save", () => manualReceipt(true));
  it.each([false, true])("warns of a filed termination with manual sweep and typed identity %s", async typed => {
    const c = await composition({ loseTermination: () => {
      c.clock.advanceWall(2);
      return false;
    } });
    const omissions = [...(typed ? typedIdentity() : OMIT_KRONOS), { step: "pending-termination", facts: {} }], run = await c.execute(c.begin([], false, omissions));
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(run.lifecycle));
    assert.deepEqual(c.nodeSpans(run, "clear-pending"), [["skipped", "step-omitted"]]);
    assert.deepEqual(c.nodeSpans(run, "filing-job").map(([outcome]) => outcome), [typed ? "done" : "skipped"]);
    const { database, clock } = c, authority = { ...database.authority }, { runStateFacts, runCheckpoints } = authority;
    const source = { runId: run.envelope.runId, expectedVersion: run.version };
    const values = () => readRerunValues({ database: { authority, runLifecycle: database.runLifecycle, withAuthorityReadSnapshot: database.withAuthorityReadSnapshot.bind(database) },
      reader: testRunService(database, clock), descriptors: { resolve: id => id === separationsDescriptor.id ? separationsDescriptor : undefined } }, source);
    const preview = () => previewRerunWarnings(authority, separationsDescriptor, { ...source, intent: "rerun",
      selectedStepKeys: separationsDescriptor.timeline.map(step => step.key).filter(key => !omissions.some(omitted => omitted.step === key)) });
    const filing = node("file-termination"), read = workflow.descriptorRuntimeNodes;
    assert.ok(filing.kind === "transaction");
    const bind = vi.fn(filing.commit.bind), routed = nodes.map(n => n === filing ? { ...filing, commit: { ...filing.commit, bind } } : n);
    using _nodes = vi.spyOn(workflow, "descriptorRuntimeNodes").mockImplementation(d => d === separationsDescriptor ? routed : read(d));
    const expected = { positionNumber: "40012345", typedJob: { payrollTitleCode: "004921", departmentCode: "000412", hrStatus: "Active" } }, plan = preview();
    assert.ok(plan.warnings.some(warning => warning.nodeId === "file-termination"), JSON.stringify(plan.warnings));
    if (typed) expect(bind).toHaveReturnedWith(expect.objectContaining(expected));
    bind.mockClear();
    assert.equal(values().state, "available");
    if (typed) {
      expect(bind).toHaveReturnedWith(expect.objectContaining(expected));
      const rows = runCheckpoints.listByItem(separationsDescriptor.id, run.envelope.itemId), employment = rows.find(row => row.nodeId === "employment");
      assert.ok(employment?.assertion?.step === "identity-check");
      authority.runCheckpoints = { ...runCheckpoints, listByItem: () => rows.map(row => row === employment ? { ...row, assertion: undefined } : row) };
    } else {
      const intent = c.writeIntents(run).find(row => row.taskId === "ucpath/create-termination");
      assert.ok(intent?.status === "committed");
      const facts = runStateFacts.list(source.runId), skip = facts.find(({ fact }) => fact.kind === "step-finished" && fact.execution.startsWith(`${run.envelope.traceId}/filing-job#`))?.fact;
      assert.ok(skip?.kind === "step-finished" && skip.notRunReason === "condition-false");
      skip.at = IsoInstantSchema.parse(new Date(Date.parse(intent.fencedAt) + 1).toISOString());
      assert.ok(Date.parse(skip.at) < Date.parse(intent.confirmedAt));
      authority.runStateFacts = { ...runStateFacts, list: () => facts };
      const { writeIntents } = authority, sibling = { ...intent, writeIntentId: WriteIntentIdSchema.parse(crypto.randomUUID()), fencedAt: intent.confirmedAt };
      for (const mismatch of [{ runAttempt: PositiveIntSchema.parse(intent.runAttempt + 1) },
        { confirmedAt: IsoInstantSchema.parse(new Date(Date.parse(intent.confirmedAt) + 1).toISOString()) }]) {
        authority.writeIntents = { ...writeIntents, listByBusinessKey: (system, digest) => [...writeIntents.listByBusinessKey(system, digest), { ...sibling, ...mismatch }] };
        assert.throws(preview, /Rerun transaction permanent proof link is invalid/);
        assert.deepEqual(values(), { state: "refused", code: "source-invalid" });
      }
      authority.writeIntents = writeIntents;
    }
    assert.throws(preview, typed ? /Transaction assertion does not match/ : /Rerun transaction permanent proof link is invalid/);
    assert.deepEqual(values(), { state: "refused", code: "source-invalid" });
  });
  it("settles a saved Kuali finalization behind a committed UCPath termination", async () => {
    const c = await composition({ beforeKualiFinalization: () => {
      c.kuali.readBackThrows = new Error("Synthetic lost Kuali read-back");
    } });
    const started = c.begin([], false, [...OMIT_KRONOS, { step: "pending-termination", facts: {} }]);
    const parked = await c.execute(started);
    assert.ok(parked.lifecycle.state === "parked-write", JSON.stringify(parked.lifecycle));
    const intents = c.writeIntents(parked);
    assert.ok(intents.some(intent => intent.taskId === "ucpath/create-termination" && intent.status === "committed"));
    const finalization = intents.find(intent => intent.taskId === "kuali/save-separation-finalization");
    assert.ok(finalization?.status === "parked");
    assert.ok(c.kuali.persistedFinalization);
    const commits = c.commits();
    assert.deepEqual(commits, ["commit:kuali.rrss-document.save-button", "commit:ucpath.smart-hr.save-and-submit-button"]);
    delete c.kuali.readBackThrows;
    const before = c.kuali.events.length;
    assert.equal(c.answerSaved(parked).state, "applied");
    const done = await c.execute(started);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done.lifecycle));
    assert.deepEqual(c.commits(), commits);
    assert.equal(c.kuali.events.slice(before).filter(event => event.startsWith("read-back-finalization:")).length, 1);
    assert.equal(c.database.authority.writeIntents.getPublication(finalization.writeIntentId)?.ledger.proofSource, "operator-attestation");
    assert.equal(c.database.authority.writeIntents.get(finalization.writeIntentId)?.generation, finalization.generation);
  });
  it("finalizes Kuali once more after Not saved behind a committed UCPath termination", async () => {
    let finalizations = 0;
    const c = await composition({ beforeKualiFinalization: () => {
      finalizations += 1;
      if (finalizations > 1) return;
      c.kuali.commitFinalizationDoesNotPersist = true;
      c.kuali.readBackThrows = new Error("Synthetic lost Kuali read-back");
    } });
    c.systemClock.setWall(c.clock.now());
    const started = c.begin([], false, [...OMIT_KRONOS, { step: "pending-termination", facts: {} }]);
    const parked = await c.execute(started);
    assert.ok(parked.lifecycle.state === "parked-write", JSON.stringify(parked.lifecycle));
    const { writeIntentId, intentGeneration } = parked.lifecycle;
    assert.equal(c.database.authority.writeIntents.get(writeIntentId)?.taskId, "kuali/save-separation-finalization");
    assert.equal(c.kuali.persistedFinalization, undefined);
    delete c.kuali.readBackThrows;
    c.kuali.commitFinalizationDoesNotPersist = false;
    assert.equal(c.answerNotSaved(parked).state, "applied");
    const done = await c.execute(started);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done.lifecycle));
    assert.ok(c.kuali.persistedFinalization);
    assert.deepEqual(c.commits(), ["commit:kuali.rrss-document.save-button", "commit:kuali.rrss-document.save-button",
      "commit:ucpath.smart-hr.save-and-submit-button"]);
    const settled = c.database.authority.writeIntents.get(writeIntentId);
    assert.ok(settled?.status === "committed");
    assert.equal(settled.generation, Number(intentGeneration) + 1);
  });
  it("files the termination once more after Not saved behind a committed pending sweep", async () => {
    let submissions = 0;
    const c = await composition({ loseTermination: () => {
      submissions += 1;
      return submissions === 1;
    } });
    const sweptId = seedHypotheticalPendingSweep(c.ucpath);
    c.systemClock.setWall(c.clock.now());
    const started = c.begin([]);
    const parked = await c.execute(started);
    assert.ok(parked.lifecycle.state === "parked-write", JSON.stringify(parked.lifecycle));
    const { writeIntentId, intentGeneration } = parked.lifecycle;
    assert.equal(c.database.authority.writeIntents.get(writeIntentId)?.taskId, "ucpath/create-termination");
    assertCommittedPendingSweep(c.database, parked, sweptId);
    assert.equal(c.ucpath.rows.length, 0);
    assert.equal(c.answerNotSaved(parked).state, "applied");
    const done = await c.execute(started);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done.lifecycle));
    assert.deepEqual(c.ucpath.events.filter(event => event.startsWith("commit:")), [UCPATH_SMART_HR_DELETE_SELECTED_BUTTON,
      UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON, UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON].map(button => `commit:${button}`));
    assert.deepEqual(c.ucpath.rows.map(row => row.transactionId), [COMPOSITION_RECEIPT]);
    assert.equal(c.database.authority.writeIntents.get(writeIntentId)?.generation, Number(intentGeneration) + 1);
  });
  async function answerSavedLater(waitedMs: number, laterTitle?: string, pending: "hypothetical-sweep" | "empty" = "hypothetical-sweep") {
    const jobReads: (string | undefined)[] = [];
    const c = await composition({ loseTermination: () => true, onJobSummary: () => {
      jobReads.push(jobReads.length === 0 ? undefined : laterTitle);
      return jobReads.at(-1);
    } });
    const sweptId = pending === "hypothetical-sweep" ? seedHypotheticalPendingSweep(c.ucpath) : undefined;
    c.systemClock.setWall(c.clock.now());
    const started = c.begin([]), parked = await c.execute(started);
    assert.ok(parked.lifecycle.state === "parked-write", JSON.stringify(parked.lifecycle));
    const { writeIntentId, intentGeneration } = parked.lifecycle;
    const { writeIntents } = c.database.authority;
    assert.equal(writeIntents.get(writeIntentId)?.taskId, "ucpath/create-termination");
    if (sweptId !== undefined) assertCommittedPendingSweep(c.database, parked, sweptId);
    const filed = c.ucpath.events.filter(event => event.startsWith("commit:"));
    const clicks = sweptId === undefined ? [UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON]
      : [UCPATH_SMART_HR_DELETE_SELECTED_BUTTON, UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON];
    assert.deepEqual(filed, clicks.map(button => `commit:${button}`));
    assert.deepEqual([...c.ucpath.rows], []);
    c.ucpath.rows.push({ transactionId: COMPOSITION_RECEIPT, emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Pending",
      startDate: COMPOSITION_EFFECTIVE_DATE, displayedName: COMPOSITION_UCPATH_NAME });
    c.ucpath.employmentRecords.push({ transactionId: COMPOSITION_RECEIPT, emplRecord: "0", positionNumber: "40012345", comments: operatorComments, initiatorComments: operatorComments, });
    c.clock.advanceWall(waitedMs);
    c.systemClock.setWall(c.clock.now());
    assert.equal(c.answerSaved(parked, COMPOSITION_RECEIPT).state, "applied");
    const ended = await c.execute(started);
    const settled = writeIntents.get(writeIntentId);
    assert.ok(settled?.status === "committed" && settled.generation === intentGeneration, JSON.stringify([ended.lifecycle, settled]));
    const publication = writeIntents.getPublication(writeIntentId);
    assert.equal(UcpathTerminationProofSchema.parse(publication?.ledger.proof.value).transactionId, COMPOSITION_RECEIPT);
    assert.deepEqual(c.ucpath.rows.map(row => row.transactionId), [COMPOSITION_RECEIPT]);
    assert.deepEqual(c.ucpath.events.filter(event => event.startsWith("commit:")), filed);
    return { c, ended, jobReads };
  }
  it("finalizes Kuali after Saved on a termination behind a committed pending sweep, without filing again", async () => {
    const { c, ended } = await answerSavedLater(60_000);
    assert.ok(ended.lifecycle.state === "terminal" && ended.lifecycle.outcome === "done", JSON.stringify(ended.lifecycle));
    assert.ok(c.kuali.persistedFinalization);
  });
  it("finalizes Kuali after Saved on a termination behind a read-only empty pending check, without filing again", async () => {
    const { c, ended } = await answerSavedLater(60_000, undefined, "empty");
    assert.ok(ended.lifecycle.state === "terminal" && ended.lifecycle.outcome === "done", JSON.stringify(ended.lifecycle));
    assert.ok(c.kuali.persistedFinalization);
  });
  it("confirms the filing and reads the job again before Kuali when Saved comes five hours later", async () => {
    const { c, ended, jobReads } = await answerSavedLater(FIVE_HOURS_MS);
    assert.ok(ended.lifecycle.state === "terminal" && ended.lifecycle.outcome === "done", JSON.stringify(ended.lifecycle));
    assert.equal(jobReads.length, 2);
    assert.ok(c.kuali.persistedFinalization);
  });
  it("confirms the filing but leaves Kuali alone when the job changed before Saved came five hours later", async () => {
    const { c, ended, jobReads } = await answerSavedLater(FIVE_HOURS_MS, "CHANGED TITLE");
    assert.ok(ended.lifecycle.state === "terminal" && ended.lifecycle.outcome === "failed", JSON.stringify(ended.lifecycle));
    assert.equal(jobReads.length, 2);
    assert.ok(!c.kuali.persistedFinalization);
    assert.equal(c.kuali.events.some(event => event.startsWith("commit:")), false);
  });
  it("reruns unfinished steps after an interruption with the pending sweep done by hand, without filing again", async () => {
    const abort = new AbortController(), c = await composition({ beforeKualiFinalization: () => abort.abort() });
    const active = await c.execute(c.begin([], false, [...OMIT_KRONOS, { step: "pending-termination", facts: {} }]), abort.signal);
    assert.ok(abort.signal.aborted);
    assert.deepEqual(c.nodeSpans(active, "clear-pending"), [["skipped", "step-omitted"]]);
    assert.deepEqual(c.nodeSpans(active, "filing-job"), [["skipped", "condition-false"]]);
    assert.deepEqual(c.commits(), ["commit:ucpath.smart-hr.save-and-submit-button"]);
    const claim = runClaim(active);
    assert.ok(claim, JSON.stringify(active.lifecycle));
    const endedAt = c.clock.now().toISOString();
    const interrupted = c.database.authority.runs.transition({ runId: active.envelope.runId, expectedVersion: active.version,
      claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, now: endedAt, lifecycle: { state: "terminal", outcome: "interrupted", endedAt }, });
    assert.ok(interrupted.state === "applied", JSON.stringify(interrupted));
    const source = { runId: interrupted.run.envelope.runId, expectedVersion: interrupted.run.version };
    const values = readRerunValues({ database: c.database, reader: testRunService(c.database, c.clock),
      descriptors: { resolve: id => id === separationsDescriptor.id ? separationsDescriptor : undefined } }, source);
    assert.ok(values.state === "available" && values.snapshot.retainedSteps !== undefined, JSON.stringify(values));
    const retained = new Set(values.snapshot.retainedSteps.map(step => step.key));
    const selectedStepKeys = separationsDescriptor.timeline.map(step => step.key).filter(key => !retained.has(key));
    assert.ok(selectedStepKeys.includes("kuali-finalization"));
    const successor = c.start(undefined, [], values.snapshot.source.dryRun, { selectedStepKeys, rerunSource: { ...source, intent: "rerun", selectedStepKeys }, });
    assert.ok(successor.envelope.continuation !== undefined);
    assert.deepEqual(successor.envelope.stepOmissions, active.envelope.stepOmissions);
    const done = await c.execute(successor);
    assert.ok(done.lifecycle.state === "terminal" && done.lifecycle.outcome === "done", JSON.stringify(done.lifecycle));
    assert.deepEqual(c.commits(), ["commit:kuali.rrss-document.save-button", "commit:ucpath.smart-hr.save-and-submit-button"], "the termination is filed once");
    assert.deepEqual(c.writeIntents(done).map(intent => intent.system), ["kuali"]);
  });
  it("refuses a manual approval whose Employee ID is not the run's before any write", async () => {
    const c = await composition();
    const review = (emplId: string) => [...OMIT_KRONOS, { step: "identity-review", facts: { emplId, ucpathName: COMPOSITION_UCPATH_NAME } }];
    const wrong = await c.execute(c.begin([], false, review("10000009")));
    assert.ok(wrong.lifecycle.state === "terminal" && wrong.lifecycle.outcome !== "done", JSON.stringify(wrong.lifecycle));
    assert.deepEqual(c.commits(), []);
    assert.deepEqual(c.writeIntents(wrong), []);
    assert.deepEqual(c.nodeSpans(wrong, "pending-set"), [], "the run stops at the approval, before UCPath is touched");
    const bound = await c.execute(c.begin([], false, review(COMPOSITION_EID)));
    assert.ok(bound.lifecycle.state === "terminal" && bound.lifecycle.outcome === "done", JSON.stringify(bound.lifecycle));
  });
  it.each([{ answer: { decision: "approved", eid: COMPOSITION_EID, chosenFrom: "checked" }, label: "Approve match" },
    { answer: { decision: "rejected", reason: "Rejected in Logs" }, label: "Reject match" },
  ] as const)("keeps who answered the person review once it is $answer.decision", async ({ answer, label }) => {
    let missing = true;
    const c = await composition({ personMissing: () => missing });
    const stopped = await c.execute(c.begin([], true));
    assert.ok(stopped.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "failed" && stopped.lifecycle.failureId !== undefined, JSON.stringify(stopped.lifecycle));
    missing = false;
    const selectedStepKeys = separationsDescriptor.timeline.map(step => step.key).filter(key => key !== "kronos-timecard");
    const started = c.start({ operatorEmployeeId: COMPOSITION_EID }, [], true, { selectedStepKeys,
      rerunSource: { runId: stopped.envelope.runId, expectedVersion: stopped.version, intent: "rerun", selectedStepKeys,
        failureCorrection: { failureId: stopped.lifecycle.failureId, inputField: "operatorEmployeeId" } } });
    assert.equal(c.parkedAt(await c.execute(started)), "identity-approval");
    assert.equal(c.answerIdentity(started, answer).state, "applied");
    const gate = GateDecisionWireSchema.parse(buildRunGate({ ...c.gateDeps, operatorName: () => "Fixture Operator" }, started.envelope.runId, undefined, c.current(started)));
    assert.ok(gate.state === "resolved", JSON.stringify(gate));
    assert.deepEqual(gate.answer, { optionId: answer.decision, label, at: gate.resolvedAt, actor: { kind: "person", name: "Fixture Operator" } });
  });
  it("skips identity approval when the document carries the Employee ID and the Kronos timecard is omitted", async () => {
    const c = await composition({ documentEid: COMPOSITION_EID }), started = c.begin([c.holding()]);
    const resumed = await c.execute(started);
    assert.deepEqual(c.searches, [{ kind: "by-eid", emplId: COMPOSITION_EID }]);
    assert.deepEqual(c.nodeSpans(resumed, "identity-approval"), [["skipped", "condition-false"]]);
    const checkpoint = readRunCheckpoint(c.database.authority, resumed.envelope, "comparison");
    const comparison = MatchIdentityOutputSchema.parse(checkpoint?.output.value);
    assert.equal(comparison.approvalRequired, false);
    assert.ok(comparison.packet.comparisons.some(row => row.documentValue === COMPOSITION_EID
      && row.note === "the Employee ID lookup and Job Summary confirm the same person"));
    assert.ok(resumed.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "done", JSON.stringify(resumed.lifecycle));
    assert.deepEqual(c.commits(), ["commit:kuali.rrss-document.save-button", "commit:ucpath.smart-hr.save-and-submit-button"]);
  });
});
