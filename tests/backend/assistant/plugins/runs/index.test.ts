import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { runsPlugin } from "../../../../../src/backend/assistant/plugins/runs/index.js";
import { AssistantToolRefusal } from "../../../../../src/backend/assistant/plugins/plugin.js";
import type { OnbaseLookupResultValue } from "../../../../../src/models/systems/onbase/read-documents.js";
import type { AssistantPluginDeps } from "../../../../../src/backend/assistant/plugins/registry.js";
import { AssistantSmartHrLookupResult } from "../../../../../src/backend/assistant/ucpath-check-evidence.js";
import { createAssistantReferenceTable, maskOperatorText } from "../../../../../src/backend/assistant/references.js";
import { RunDetailWireSchema, type RunDetailWire } from "../../../../../src/models/dashboard/run-detail.js";
import { CrossDateSearchPageSchema, CROSS_DATE_SEARCH_ORDER } from "../../../../../src/models/dashboard/search.js";
import { NodeIdSchema } from "../../../../../src/rules/identity/ids.js";
import type { z } from "zod";
import { type TerminalNotRunReasonSchema } from "../../../../../src/models/run/lifecycle-vocabulary.js";

const AT = "2026-11-08T12:00:00.000Z";
function failedRun(skipped: z.infer<typeof TerminalNotRunReasonSchema> = "branch-not-selected"): RunDetailWire {
  const runId = randomUUID(), traceId = "ws-120000-abcd";
  return RunDetailWireSchema.parse({ runId, rowRevision: 3, panelKind: "run",
    header: { runId, traceId, workflowId: "work-study", title: "Synthetic private run title", status: "failed", attempt: 1 },
    timeline: {
      events: [
        { nodeId: "ucpath-login", label: "Open UCPath", state: "done" },
        { nodeId: "paypath-open", label: "Open PayPath Actions", state: "failed" },
        { nodeId: "paypath-update", label: "Update Work-Study", state: "skipped" },
      ].map((event, index) => ({ noteId: randomUUID(), sequence: index + 1, at: AT, label: event.label, state: event.state,
        native: { eventId: randomUUID(), order: index + 1, runId, traceId, attempt: 1, nodeId: event.nodeId },
        notRun: event.state === "skipped" ? { state: "present", reason: skipped } : { state: "absent", reason: "this step ran" } })),
      steps: [
        { key: "update", label: "Update the appointment", state: "skipped",
          members: [{ nodeId: "paypath-update", label: "Update Work-Study", state: "skipped", notRunReason: skipped }] },
        { key: "sign-in", label: "Sign in to UCPath", state: "failed", members: [
          { nodeId: "ucpath-login", label: "Open UCPath", state: "done" },
          { nodeId: "paypath-open", label: "Open PayPath Actions", state: "failed" },
        ] },
      ],
    },
    gate: { state: "absent", reason: "Synthetic private gate reason" },
    outcome: { state: "terminal", result: "failed", completedAt: AT },
    context: { dataFacts: 7, evidenceFacts: 2, attempts: 1 }, availableSections: ["logs"],
  });
}

function logs(detail: RunDetailWire, version: number = detail.rowRevision) {
  const unused = () => { throw new Error("not read by read_run_logs"); };
  const deps: AssistantPluginDeps = { runDetail(id) { assert.equal(id, detail.runId); return detail; },
    search: unused, runReferenceLabel: unused, findLookupRuns: unused, ucpathCheckResult: unused, notifications: unused, workbooks: unused,
    attachment: unused, settings: unused, facts: unused };
  const tool = runsPlugin(deps, id => id).tools.find(candidate => candidate.name === "read_run_logs");
  assert.ok(tool?.kind === "read");
  const references = createAssistantReferenceTable(3), run = references.issue("R", detail.runId, "selected run", { expand: detail.runId, version });
  const context = { references, signal: new AbortController().signal, actorId: "local-operator", conversationId: randomUUID(),
    operatorText: "", assertCurrent() {}, assertRetainedCurrent() {} };
  return { read: async (last: number) => tool.output.parse(await tool.invoke({ run, last }, context)) };
}

it("names each action's served Logs step, including the failed step, without returning other run values", async () => {
  const detail = failedRun(), tool = logs(detail);
  assert.deepEqual(await tool.read(5), { total: 3, steps: [
    { at: AT, label: "Open UCPath", stepLabel: "Sign in to UCPath", state: "done", skipped: null },
    { at: AT, label: "Open PayPath Actions", stepLabel: "Sign in to UCPath", state: "failed", skipped: null },
    { at: AT, label: "Update Work-Study", stepLabel: "Update the appointment", state: "skipped", skipped: "branch-not-selected" },
  ] });
  assert.deepEqual(await tool.read(1), { total: 3, steps: [
    { at: AT, label: "Update Work-Study", stepLabel: "Update the appointment", state: "skipped", skipped: "branch-not-selected" },
  ] });
});

it("reads only the strict UCPath check result for the selected run revision", async () => {
  const fixture = failedRun();
  const detail = RunDetailWireSchema.parse({ ...fixture, header: { ...fixture.header, workflowId: "ucpath-check",
    status: "done" }, outcome: { state: "terminal", result: "verified-done", completedAt: AT } });
  const allowed = { state: "found", jobStatus: "terminated", terminationDate: "09/01/2026" } as const;
  let result: ReturnType<AssistantPluginDeps["ucpathCheckResult"]> = allowed;
  const unused = () => { throw new Error("unexpected read"); };
  const deps: AssistantPluginDeps = {
    runDetail: () => detail, ucpathCheckResult(id, version) { assert.equal(id, detail.runId); assert.equal(version, detail.rowRevision); return result; },
    search: () => CrossDateSearchPageSchema.parse({ wireVersion: 1, generatedAt: AT, totalMatches: 0, results: [],
      snapshot: { authorityGeneration: 1, order: CROSS_DATE_SEARCH_ORDER, token: "signed-snapshot" },
      coverage: { matched: 0, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 }, nextCursor: { state: "absent", reason: "end" } }),
    runReferenceLabel: unused, findLookupRuns: unused, notifications: unused, workbooks: unused, attachment: unused, settings: unused, facts: unused,
  };
  const tool = runsPlugin(deps, id => id).tools.find(candidate => candidate.name === "read_run");
  assert.ok(tool?.kind === "read");
  const references = createAssistantReferenceTable(3), run = references.issue("R", detail.runId, "selected run", { expand: detail.runId, version: detail.rowRevision });
  const context = { references, signal: new AbortController().signal, actorId: "local-operator", conversationId: randomUUID(),
    operatorText: "", assertCurrent() {}, assertRetainedCurrent() {} };
  const read = async () => {
    const value = await tool.invoke({ run, payPath: null }, context);
    assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
    assert.equal(JSON.stringify(value).includes("Synthetic private run title"), false);
    const check: unknown = Reflect.get(value, "ucpathCheck");
    return check;
  };
  assert.deepEqual(await read(), allowed);
  for (const state of ["not-found", "multiple-matches"] as const) {
    result = { state };
    assert.deepEqual(await read(), { state });
  }
  const otherPhones = [{ type: "Work", number: "202-555-0110", extension: "12" }];
  const contact = {
    name: "Example Contact", relationship: "Parent",
    phone: { type: "Primary", number: "2025550100" },
    otherPhones,
    address: { kind: "explicit", fields: {
      address1: "1 Example Street", address2: null, city: "Example", state: "CA", postalCode: "90000", country: null,
    } },
  } as const;
  result = { state: "contacts-on-file", contacts: [contact] };
  assert.deepEqual(await read(), { state: "contacts-on-file", contacts: [contact] });
  result = { state: "no-contacts" };
  assert.deepEqual(await read(), { state: "no-contacts" });
  const unexpectedContact = { ...contact, extraField: "private" };
  result = { state: "contacts-on-file", contacts: [unexpectedContact] };
  await assert.rejects(read(), /unrecognized|Unrecognized/u);
  const unexpected = { ...allowed, ssn: "private" };
  result = unexpected;
  await assert.rejects(read(), /unrecognized|Unrecognized/u);
  result = { ...allowed, terminationDate: "02/31/2026" };
  await assert.rejects(read());
});

it("names the owning step for an additional comparison node", async () => {
  const detail = failedRun(), [event] = detail.timeline.events;
  assert.ok(event?.native);
  const aggregate = RunDetailWireSchema.parse({ ...detail, timeline: {
    events: [{ ...event, categoryKey: "crm-data", label: "Compare reference fields",
      native: { ...event.native, nodeId: "reference-fields-crm-source" } }],
    steps: [{ key: "crm-data", label: "Read and validate hire data", state: "active", members: [{
      nodeId: "reference-fields-start", additionalNodeIds: ["reference-fields-crm-source"],
      categoryKey: "crm-data", label: "Check reference spreadsheets", state: "active",
    }] }],
  } });
  assert.deepEqual(await logs(aggregate).read(5), { total: 1, steps: [
    { at: AT, label: "Compare reference fields", stepLabel: "Read and validate hire data", state: "done", skipped: null },
  ] });
});

it("refuses events without one served Logs step instead of inventing a step name", async () => {
  const detail = failedRun(), { events, steps } = detail.timeline, unmatched = NodeIdSchema.parse("unmatched");
  assert.ok(steps);
  const timelines: RunDetailWire["timeline"][] = [
    { events },
    { events: events.map(event => ({ ...event, native: undefined })), steps },
    { events, steps: steps.map(step => ({ ...step, members: step.members.map(member => ({ ...member, nodeId: unmatched })) })) },
    { events, steps: [...steps, ...steps] },
  ];
  for (const timeline of timelines) await assert.rejects(logs({ ...detail, timeline }).read(5),
    (error: unknown) => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_READ_UNAVAILABLE");
});

it("returns the skipped action when required evidence is unavailable", async () => {
  assert.deepEqual(await logs(failedRun("required-evidence-unavailable")).read(1), { total: 3, steps: [
    { at: AT, label: "Update Work-Study", stepLabel: "Update the appointment", state: "skipped", skipped: "required-evidence-unavailable" },
  ] });
});

it("keeps an empty timeline readable without inventing step metadata", async () => {
  const detail = failedRun();
  assert.deepEqual(await logs({ ...detail, timeline: { events: [] } }).read(5), { total: 0, steps: [] });
});

it("refuses a stale selected run before returning its step names", async () => {
  await assert.rejects(logs(failedRun(), 2).read(5),
    (error: unknown) => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_READ_STALE");
});

it("reads only the bounded OnBase lookup proof for the selected run revision", async () => {
  const fixture = failedRun();
  const detail = RunDetailWireSchema.parse({ ...fixture, header: { ...fixture.header, workflowId: "onbase-lookup",
    status: "done" }, outcome: { state: "terminal", result: "verified-done", completedAt: AT } });
  const proof = { state: "unknown", comparisonMode: "exact-page", reason: "retrieval-incomplete" } as const;
  const privateProof = { ...proof, pageSha256: "a".repeat(64), name: "Private Example", emplId: "10000001" };
  let result: OnbaseLookupResultValue = proof;
  const unused = () => { throw new Error("unexpected read"); };
  const onbaseLookupResult = (id: string, version: number) => {
    assert.equal(id, detail.runId);
    assert.equal(version, detail.rowRevision);
    return result;
  };
  const tool = runsPlugin({
    onbaseLookupResult, runDetail: () => detail,
    search: () => CrossDateSearchPageSchema.parse({ wireVersion: 1, generatedAt: AT, totalMatches: 0, results: [],
      snapshot: { authorityGeneration: 1, order: CROSS_DATE_SEARCH_ORDER, token: "signed-snapshot" },
      coverage: { matched: 0, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 }, nextCursor: { state: "absent", reason: "end" } }),
    ucpathCheckResult: unused, runReferenceLabel: unused, findLookupRuns: unused, notifications: unused, workbooks: unused,
    attachment: unused, settings: unused, facts: unused,
  }, id => id).tools.find(candidate => candidate.name === "read_run");
  assert.ok(tool?.kind === "read");
  assert.match(tool.description, /Presence mode searched by employee and document type, whatever the document name/u);
  const references = createAssistantReferenceTable(3);
  const run = references.issue("R", detail.runId, "selected run", { expand: detail.runId, version: detail.rowRevision });
  const context = { references, signal: new AbortController().signal, actorId: "local-operator", conversationId: randomUUID(),
    operatorText: "", assertCurrent() {}, assertRetainedCurrent() {} };
  const read = () => tool.invoke({ run, payPath: null }, context);
  const expected = { run, workflow: "onbase-lookup", person: null, status: "done", attempt: 1, version: 3,
    gate: { state: "absent", label: null, resolution: null, reason: null },
    outcome: { state: "terminal", result: "verified-done", dryRunPreview: false, completedAt: AT, reason: null },
    failure: null, ucpathCheck: null, onbaseLookup: proof };
  assert.deepEqual(await read(), expected);
  result = { state: "exact-page-absent", comparisonMode: "exact-page" };
  assert.deepEqual(await read(), { ...expected, onbaseLookup: result });
  result = privateProof;
  await assert.rejects(read(), (error: unknown) => error instanceof AssistantToolRefusal && error.code === "ASSISTANT_READ_UNAVAILABLE");
});

it("passes the exact employee and position to the retained PayPath reader for a current run reference", async () => {
  const detail = failedRun();
  const unused = () => { throw new Error("unexpected read"); };
  const deps: AssistantPluginDeps = {
    runDetail: () => detail,
    search: () => CrossDateSearchPageSchema.parse({ wireVersion: 1, generatedAt: AT, totalMatches: 0, results: [],
      snapshot: { authorityGeneration: 1, order: CROSS_DATE_SEARCH_ORDER, token: "signed-snapshot" },
      coverage: { matched: 0, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 }, nextCursor: { state: "absent", reason: "end" } }),
    payPathFiling(id: string, version: number, target: unknown) {
      assert.equal(id, detail.runId);
      assert.equal(version, detail.rowRevision);
      const exact = { emplId: "10000001", positionNumber: "40012345" };
      if (typeof target === "object" && target !== null && "transactionNumber" in target) {
        assert.deepEqual(target, { ...exact, transactionNumber: "T1234567" });
        return { source: "relay-paypath-filing", state: "unknown", liveVerification: "unknown", reason: "transaction-number-unverified" };
      }
      assert.deepEqual(target, exact);
      return { source: "relay-paypath-filing", state: "recorded-filing", liveVerification: "unknown", effectiveDate: "08/03/2026" };
    },
    ucpathCheckResult: unused, runReferenceLabel: unused, findLookupRuns: unused, notifications: unused, workbooks: unused,
    attachment: unused, settings: unused, facts: unused,
  };
  const tool = runsPlugin(deps, id => id).tools.find(candidate => candidate.name === "read_run");
  assert.ok(tool?.kind === "read");
  const references = createAssistantReferenceTable(3);
  const run = references.issue("R", detail.runId, "selected run", { version: detail.rowRevision });
  const person = references.issue("P", "eid:10000001", "selected employee", { expand: "10000001" });
  const context = { references, signal: new AbortController().signal, actorId: "local-operator", conversationId: randomUUID(),
    operatorText: "", assertCurrent() {}, assertRetainedCurrent() {} };
  const request = { run, payPath: { person, positionNumber: "40012345", transactionNumber: null } };
  assert.equal(tool.parameters.safeParse({ run }).success, false);
  assert.deepEqual(tool.parameters.parse({ run, payPath: null }), { run, payPath: null });
  assert.equal(tool.parameters.safeParse({ run, payPath: { person, positionNumber: "40012345" } }).success, false);
  const value = await tool.invoke(request, context);
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  assert.deepEqual(Reflect.get(value, "payPathFiling"), {
    source: "relay-paypath-filing", state: "recorded-filing", liveVerification: "unknown", effectiveDate: "08/03/2026",
  });
  const [employee, positionNumber, transactionNumber] = maskOperatorText("10000001 40012345 T1234567", references).split(" ");
  const masked = { run, payPath: { person: employee, positionNumber, transactionNumber } };
  assert.deepEqual(tool.parameters.parse(masked), masked);
  const unverified = await tool.invoke(masked, context);
  assert.ok(unverified !== null && typeof unverified === "object");
  assert.deepEqual(Reflect.get(unverified, "payPathFiling"), {
    source: "relay-paypath-filing", liveVerification: "unknown", state: "unknown", reason: "transaction-number-unverified",
  });
  const nameOnly = references.issue("P", "Synthetic Person", "Synthetic Person");
  await assert.rejects(tool.invoke({ ...request, payPath: { ...request.payPath, person: nameOnly } }, context), /ASSISTANT_READ_UNAVAILABLE/u);
  const personNumber = maskOperatorText("P002209631", references);
  await assert.rejects(tool.invoke({ ...request, payPath: { ...request.payPath, transactionNumber: personNumber } }, context),
    /ASSISTANT_READ_UNAVAILABLE/u);
  const stale = references.issue("R", detail.runId, "selected run", { version: detail.rowRevision - 1 });
  await assert.rejects(tool.invoke({ ...request, run: stale }, context), /ASSISTANT_READ_STALE/u);
});

it("returns the retained Smart HR lookup without employee IDs, full transaction numbers or actions", async () => {
  const fixture = failedRun();
  const detail = RunDetailWireSchema.parse({ ...fixture, header: { ...fixture.header, workflowId: "ucpath-transaction-lookup",
    status: "done" }, outcome: { state: "terminal", result: "verified-done", completedAt: AT } });
  const lookup = AssistantSmartHrLookupResult.parse({ source: "smart-hr", state: "matched", observedAt: AT,
    scannedRowCount: 1, appliedFilters: ["status"], excludedByFilter: [{ filter: "status", excludedCount: 0 }],
    rows: [{ transactionLastFour: "4567", approvalStatus: "Pending", startDate: "07/01/2026",
      submittedAt: "06/30/26 9:12:34.123456AM" }] });
  const unused = () => { throw new Error("unexpected read"); };
  const deps: AssistantPluginDeps = {
    runDetail: () => detail,
    search: () => CrossDateSearchPageSchema.parse({ wireVersion: 1, generatedAt: AT, totalMatches: 0, results: [],
      snapshot: { authorityGeneration: 1, order: CROSS_DATE_SEARCH_ORDER, token: "signed-snapshot" },
      coverage: { matched: 0, subjectUnavailable: 0, actorUnavailable: 0, candidateLimit: 10000 }, nextCursor: { state: "absent", reason: "end" } }),
    smartHrLookupResult(id, version) {
      assert.equal(id, detail.runId);
      assert.equal(version, detail.rowRevision);
      return lookup;
    },
    ucpathCheckResult: unused, runReferenceLabel: unused, findLookupRuns: unused, notifications: unused, workbooks: unused,
    attachment: unused, settings: unused, facts: unused,
  };
  const tool = runsPlugin(deps, id => id).tools.find(candidate => candidate.name === "read_run");
  assert.ok(tool?.kind === "read");
  const references = createAssistantReferenceTable(3);
  const run = references.issue("R", detail.runId, "selected run", { expand: detail.runId, version: detail.rowRevision });
  const context = { references, signal: new AbortController().signal, actorId: "local-operator", conversationId: randomUUID(),
    operatorText: "", assertCurrent() {}, assertRetainedCurrent() {} };
  const value = await tool.invoke({ run, payPath: null }, context);
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  assert.deepEqual(Reflect.get(value, "smartHrLookup"), lookup);
  const published = JSON.stringify(value);
  assert.equal(published.includes("10000001"), false);
  assert.equal(published.includes("T1234567"), false);
  assert.equal(published.includes("TER"), false);
});
