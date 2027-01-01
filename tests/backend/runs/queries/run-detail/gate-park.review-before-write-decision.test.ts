import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { buildRunGate, hireReviewDecision } from "../../../../../src/backend/runs/queries/run-detail/gate-park.js";
import { gateDecisionFor } from "../../../../../src/models/trust/gate-decisions.js";
import { OnboardingReadOtherHires } from "../../../../../src/models/workflows/onboarding/read-other-hires.js";
import { SearchPersonMatchOutputSchema } from "../../../../../src/models/systems/ucpath/search-person-match.js";

import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { GateDecisionWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { CompareReferenceFields, referenceComparisonForGate, type ReferenceMismatch } from "../../../../../src/models/processing/workbooks/reference-fields.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import type { RunRecord } from "../../../../../src/models/run/record.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../../src/workflow-kit/workflow.js";
import { runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { onboardingModule, personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

const dateMismatch = { source: "Sample roster", sheet: "Spring 2026", row: 14, field: "hireDate", expected: "08/25/2026", actual: "09/01/2026" };

function readGate(run: RunRecord, descriptor: AnyWorkflowDescriptor, mismatches: readonly ReferenceMismatch[]) {
  const { runId, workflow, itemId, attempt, descriptorVersion, contractFingerprint } = run.envelope;
  const output = { schemaHash: deriveSchemaHash(CompareReferenceFields.output, "output"),
    value: CompareReferenceFields.output.parse({ captured: null, review: true, matches: [], mismatches }) };
  const deps = {
    runReader: { read: () => ({ state: "present", run }) },
    authority: { listGateResults: () => [], getRun: () => run },
    projection: { queueSurface: () => ({ actions: [{ kind: "command", key: "cancel", label: "Cancel run", command: "cancel" }] }) },
    canonical: { descriptors: { resolve: () => descriptor }, database: { authority: {
      runCheckpoints: { listByAttempt: () => [{ runId, workflowId: workflow, itemId, attempt, descriptorVersion, contractFingerprint, output }] },
    } } },
  } as unknown as RunDetailQueryDeps;
  return GateDecisionWireSchema.parse(buildRunGate(deps, runId, undefined, run));
}

const SOURCE = "Sample roster › Spring 2026, row 14";
const dateRow = { label: "Start date", run: "09/01/2026", spreadsheet: "08/25/2026" };
const nameMismatch = { ...dateMismatch, field: "fullName", expected: "Example A", actual: "Example B" };
const nameRow = { label: "Legal name", run: "Example B", spreadsheet: "Example A" };

it.each([
  { shows: "one field", mismatches: [dateMismatch], title: "Start date differs from the spreadsheet", differences: [{ source: SOURCE, rows: [dateRow] }] },
  { shows: "every field of one row", mismatches: [dateMismatch, nameMismatch], title: "2 values differ from the spreadsheet", differences: [{ source: SOURCE, rows: [dateRow, nameRow] }] },
  { shows: "one field that differs twice in one row", mismatches: [nameMismatch, { ...nameMismatch, actual: "Example C" }],
    title: "2 values differ from the spreadsheet", differences: [{ source: SOURCE, rows: [nameRow, { ...nameRow, run: "Example C" }] }] },
  { shows: "each worksheet row by itself", mismatches: [dateMismatch, { ...nameMismatch, sheet: "Fall 2026", row: 3 }],
    title: "2 values differ from the spreadsheet", differences: [{ source: SOURCE, rows: [dateRow] }, { source: "Sample roster › Fall 2026, row 3", rows: [nameRow] }] },
  { shows: "an empty spreadsheet value", mismatches: [{ ...dateMismatch, expected: "" }], title: "Start date differs from the spreadsheet",
    differences: [{ source: SOURCE, rows: [{ ...dateRow, spreadsheet: "" }] }] },
])("serves $shows as typed differences", ({ mismatches, title, differences }) => {
  const gateId = "reference-field-review-crm-source";
  const { descriptor } = onboardingModule;
  const run = runRecordOf({ seed: 1, workflow: descriptor.id, descriptor, claimGeneration: 1, version: 3,
    lifecycle: { state: "parked-gate", gateId, resumeAt: gateId, parkedAt: "2026-11-24T20:00:00.000Z" } });
  const gate = readGate(run, descriptor, mismatches);
  assert.equal(gate.state, "open");
  assert.equal(gate.decision?.title, title);
  assert.equal(gate.decision?.context, undefined);
  assert.deepEqual(gate.decision?.spreadsheetDifferences, differences);
  assert.deepEqual(gate.decision?.options.map(option => [option.label, option.send]), [
    ["Continue anyway", { via: "gate-arm", gateNodeId: gateId, expectedVersion: 3, arm: "continue" }],
    ["Cancel run", { via: "row-action", actionKey: "cancel" }],
  ]);
});

it("refuses a stored workbook source with no retained name", () => {
  const gateId = "reference-field-review-crm-source";
  const { descriptor } = onboardingModule;
  const run = runRecordOf({ seed: 1, workflow: descriptor.id, descriptor, claimGeneration: 1, version: 3,
    lifecycle: { state: "parked-gate", gateId, resumeAt: gateId, parkedAt: "2026-11-24T20:00:00.000Z" } });
  const mismatch = { ...dateMismatch, source: `${"a".repeat(64)}/sheet` };
  assert.throws(() => readGate(run, descriptor, [mismatch]), { name: "WorkbookLibraryError", code: "WORKBOOK_NOT_FOUND" });
});

it("withholds bound values in both the spreadsheet location and the differing values", () => {
  const referenceGate = descriptorRuntimeNodes(personLookupDescriptor).find(node =>
    node.kind === "gate" && referenceComparisonForGate(node.id) !== undefined);
  assert.ok(referenceGate);
  const original = runRecordOf({ seed: 1, workflow: personLookupDescriptor.id, descriptor: personLookupDescriptor,
    claimGeneration: 1, version: 3, lifecycle: { state: "parked-gate", gateId: referenceGate.id, resumeAt: referenceGate.id,
      parkedAt: "2026-11-24T20:00:00.000Z" } });
  const boundValue = "00000007";
  const run: RunRecord = { ...original, input: { ...original.input, parsed: { ...original.input.parsed,
    value: { emplId: boundValue }, protectedBindings: [{ kind: "test-data-local", inputPath: "emplId",
      name: "personLookupCanaryEid", sourceId: uuidOf(88) }] } } };
  const gate = readGate(run, personLookupDescriptor, [{ ...dateMismatch, field: "eid", source: `Sample ${boundValue}`,
    sheet: boundValue, expected: `Example ${boundValue}`, actual: boundValue }]);
  assert.equal(gate.state, "open");
  assert.deepEqual(gate.decision?.spreadsheetDifferences, [{ source: "Protected value › Protected value, row 14",
    rows: [{ label: "Employee ID", run: "Protected value", spreadsheet: "Protected value" }] }]);
  assert.equal(JSON.stringify(gate).includes(boundValue), false);
  const twoSources = readGate(run, personLookupDescriptor, ["First", "Second"].map(name => ({ ...dateMismatch, source: `${name} ${boundValue}` })));
  assert.equal(twoSources.state, "open");
  assert.equal(twoSources.decision?.spreadsheetDifferences?.length, 2, "two workbooks that read the same stay two tables");
});

const ARMS = gateDecisionFor("onboarding", "hire-review").arms;
const PERSON = { emplId: "10001234", name: "Fixture Person" };
const SSN = "123456789";
const NAMES = { firstName: "Leona", middleName: "Morgan", lastName: "Ravenshaw", preferredFirstName: "Lee", preferredMiddleName: "", preferredLastName: "Ravenshaw", ssn: SSN };
const send = (arm: string) => ({ via: "gate-arm", gateNodeId: "hire-review", expectedVersion: 7, arm });
const DROPPED = ["10000001", "10000002", "10000003"].map(emplId => ({ emplId, name: "Other, Person" }));
const allDropped = SearchPersonMatchOutputSchema.parse({ hits: DROPPED, confirmed: [], dropped: DROPPED.map(hit => ({ ...hit, reason: "Last name does not match" })) });

describe("hireReviewDecision", () => {
  it("serves only Approve new hire when the match found nobody", () => {
    const decision = hireReviewDecision("new-hire", SearchPersonMatchOutputSchema.parse({ hits: [], confirmed: [], dropped: [] }), NAMES, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 });
    assert.equal(decision?.type, "review-before-write");
    assert.deepEqual(decision?.options.map(({ id, send: sent, recommended, input }) => [id, sent, recommended, input]),
      [["new-hire", send("new-hire"), true, undefined]]);
    assert.equal(decision?.context, "Legal: last Ravenshaw, first Leona, middle Morgan · Preferred: last Ravenshaw, first Lee");
  });

  it("serves Use existing employee with only the Person Org confirmed matches, and no new hire", () => {
    const other = { emplId: "10000002", name: "Dropped Person" };
    const decision = hireReviewDecision("new-hire", SearchPersonMatchOutputSchema.parse({ hits: [PERSON, other],
      confirmed: [PERSON], dropped: [{ ...other, reason: "dob" }] }), NAMES, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 });
    assert.deepEqual(decision?.options.map(({ id }) => id), ["existing-person"]);
    const input = decision?.options[0]?.input;
    assert.equal(input?.kind, "candidate");
    assert.deepEqual(input?.kind === "candidate" ? input.table.rows : undefined, [{ id: PERSON.emplId, name: PERSON.name, eid: PERSON.emplId,
      cells: [{ columnId: "name", value: PERSON.name }, { columnId: "eid", value: "••••1234" }] }]);
    assert.equal(input?.kind === "candidate" ? input.table.typed : "absent", undefined, "an existing EID is never typed");
    assert.equal(decision?.options[0]?.confirm, undefined);
  });

  it("serves both arms over an all-dropped match: the same-name dropped hit first, then a new hire that rules every hit out", () => {
    const sameName = { emplId: "10000002", name: "Ravenshaw, Leona" };
    const hits = [DROPPED[0], sameName, DROPPED[2]];
    const match = SearchPersonMatchOutputSchema.parse({ hits, confirmed: [],
      dropped: [{ ...DROPPED[0], reason: "Last name does not match" }, { ...sameName, reason: "No Person Org record" }, { ...DROPPED[2], reason: "Last name does not match" }] });
    const decision = hireReviewDecision("new-hire", match, NAMES, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 });
    assert.deepEqual(decision?.options.map(({ id, send: sent, recommended }) => [id, sent, recommended]),
      [["existing-person", send("existing-person"), true], ["new-hire", send("new-hire"), undefined]]);
    const [existing, newHire] = decision?.options ?? [];
    assert.ok(existing?.input?.kind === "candidate");
    assert.equal(existing.input.table.title, "UCPath matches");
    assert.equal(existing.input.table.typed, undefined);
    assert.deepEqual(existing.input.table.columns.map(({ id }) => id), ["name", "check", "eid"]);
    assert.deepEqual(existing.input.table.rows.map(row => [row.id, row.cells]), [[sameName.emplId, [
      { columnId: "name", value: sameName.name }, { columnId: "eid", value: "••••0002" }, { columnId: "check", value: "No Person Org record", tone: "attention" }]]]);
    assert.equal(existing.confirm?.tone, "destructive");
    assert.equal(newHire?.label, "File as a new hire");
    assert.equal(newHire?.confirm?.tone, "destructive");
    assert.match(newHire?.confirm?.body ?? "", /all 3 UCPath matches/u);
    assert.equal(decision?.context, "Legal: last Ravenshaw, first Leona, middle Morgan · Preferred: last Ravenshaw, first Lee · UCPath: 3 matches, 0 confirmed · Searched: name, DOB, SSN · "
      + "Other name: Other, Person (••••0001, Last name does not match) · Other name: Other, Person (••••0003, Last name does not match) · If one is this person, cancel and file the rehire by hand in UCPath");
  });

  it("never offers a dropped hit under another name: it lists them with their reasons and the manual rehire path", () => {
    const decision = hireReviewDecision("new-hire", allDropped, NAMES, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 });
    assert.deepEqual(decision?.options.map(({ id }) => id), ["new-hire"]);
    assert.equal(JSON.stringify(decision?.options).includes("10000001"), false, "no option carries a different-name hit");
    const context = decision?.context;
    assert.ok(context !== undefined, "expected hire-review context");
    assert.ok(context.includes("Other name: Other, Person (••••0001, Last name does not match) · Other name: Other, Person (••••0002, Last name does not match) · Other name: Other, Person (••••0003, Last name does not match) · If one is this person, cancel and file the rehire by hand in UCPath"), context);
    assert.match(hireReviewDecision("new-hire", allDropped, { ...NAMES, ssn: null }, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 })?.context ?? "", /Searched: name, DOB · Other name/u);
  });

  it("serves only the same-name dropped hits for a concurrent hire, only the manual rehire path when none carries the name, and never the SSN", () => {
    const deadEnd = hireReviewDecision("rehire", allDropped, NAMES, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 });
    assert.deepEqual(deadEnd?.options, [], "no arm is answerable, but the card is served instead of a bare Waiting");
    assert.match(deadEnd?.context ?? "", /Other name: Other, Person \(••••0001, Last name does not match\) · .*cancel and file the rehire by hand in UCPath$/u);
    const spaced = { emplId: "10000004", name: "Ravenshaw Jones, Leona" };
    const punctuation = hireReviewDecision("rehire", SearchPersonMatchOutputSchema.parse({ hits: [spaced], confirmed: [], dropped: [{ ...spaced, reason: "No Person Org record" }] }),
      { ...NAMES, lastName: "Ravenshaw-Jones" }, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 });
    assert.deepEqual(punctuation?.options, [], "a name equal only after punctuation is never offered: the UCPath hire accepts case and spacing alone");
    assert.match(punctuation?.context ?? "", /Other name: Ravenshaw Jones, Leona \(••••0004, No Person Org record\)/u);
    const sameName = { emplId: "10000002", name: "Ravenshaw, Leona" };
    const decision = hireReviewDecision("rehire", SearchPersonMatchOutputSchema.parse({ hits: [sameName], confirmed: [],
      dropped: [{ ...sameName, reason: "No Person Org record" }] }), NAMES, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 });
    assert.deepEqual(decision?.options.map(({ id }) => id), ["existing-person"]);
    assert.equal(JSON.stringify(decision).includes(SSN), false);
    assert.equal(JSON.stringify(hireReviewDecision("new-hire", allDropped, NAMES, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 })).includes(SSN), false);
  });

  it.each([
    [false, "T009000001: Pending, 10/02/2026, position 87654321"],
    [true, "Transaction 1: Pending"],
  ])("lists the person's other transactions with a protected roster %s", (protectedRoster, line) => {
    const transactions = OnboardingReadOtherHires.output.parse({ review: "needed", transactions: [
      { transactionId: "T009000001", approvalStatus: "Pending", effectiveDate: "10/02/2026", positionNumber: "87654321" }] }).transactions;
    const decision = hireReviewDecision("new-hire", SearchPersonMatchOutputSchema.parse({ hits: [], confirmed: [], dropped: [] }), NAMES,
      { arms: ARMS, gateId: "hire-review", expectedVersion: 7, protectedRoster, transactions });
    assert.equal(decision?.context?.split(" · ").at(-1), line);
  });

  it("serves no decision when a hit is left unclassified", () => {
    assert.equal(hireReviewDecision("new-hire", SearchPersonMatchOutputSchema.parse({ hits: [PERSON], confirmed: [], dropped: [] }), NAMES, { arms: ARMS, gateId: "hire-review", expectedVersion: 7 }), undefined);
  });
});
