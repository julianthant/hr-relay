import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { WorkflowCodeSchema } from "../../../src/models/workflow/presentation.js";
import { ReadWorkbookResult } from "../../../src/models/processing/workbooks/read-result.js";
import { ProcessEidResult } from "../../../src/models/workflows/process-eid/result.js";
import { ReadProcessEidRoster } from "../../../src/models/workflows/process-eid/read-roster.js";
import { ProcessEidCanonicalValue } from "../../../src/models/workflows/process-eid/input.js";
import { expect, it } from "vitest";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { processEidWorkflow } from "../../../src/workflows/process-eid/workflow.js";
import { processEidRowWorkflow } from "../../../src/workflows/process-eid-row/workflow.js";
import { ProcessEidRowResult } from "../../../src/models/workflows/process-eid-row/match-employee.js";
import { matchEmployeeTask } from "../../../src/workflows/process-eid-row/tasks/match-employee.js";
import { verifyRowTask } from "../../../src/workflows/process-eid-row/tasks/verify-row.js";
import { processEidContext, processEidRow, processEidLookup } from "../../support/fixtures/process-eid.js";

it("process-eid/roster — compiles read-only roster delegation with cancellation and per-row settlement", () => {
  expect(WorkflowCodeSchema.safeParse("arbitrary free text").success).toBe(false);
  expect(WorkflowCodeSchema.safeParse("PE").success).toBe(false);
  const parent = compileWorkflow(processEidWorkflow).descriptor;
  const child = compileWorkflow(processEidRowWorkflow).descriptor;
  const delegation = descriptorRuntimeNodes(parent).find(node => node.kind === "child-run");
  expect(delegation?.kind).toBe("child-run");
  if (delegation?.kind !== "child-run") throw new Error("missing child edge");
  expect(delegation.join).toBe("all-settled");
  expect(delegation.policy).toMatchObject({ cascadeCancel: "cascade", onChildFailed: "allow-partial", afterChildRetry: "resume-parent" });
  expect(descriptorRuntimeNodes(child).every(node => node.kind !== "transaction")).toBe(true);
});

it.each(["found", "pending", "not-found"] as const)("retains exact row identity for %s", async state => {
  const lookup = state === "not-found" ? { state, transactionNumber: processEidRow.transactionNumber } as const
    : { ...processEidLookup, emplId: state === "pending" ? null : "10000001" };
  const input = matchEmployeeTask.contract.input.parse({ row: processEidRow, lookup });
  const result = await matchEmployeeTask.impl.run({ input, ctx: processEidContext() });
  expect(result).toMatchObject({ state, row: processEidRow, emplId: state === "found" ? "10000001" : null });
});

it("process-eid/mismatch — withholds mismatched names and rejects duplicate rows before UCPath", async () => {
  const input = matchEmployeeTask.contract.input.parse({ row: processEidRow, lookup: { ...processEidLookup, ucpathName: "Unrelated Differentperson" } });
  expect(await matchEmployeeTask.impl.run({ input, ctx: processEidContext() })).toMatchObject({ state: "unresolved", nameMatch: "different", emplId: null });
  await expect(verifyRowTask.impl.run({ input: { ...processEidRow, conflictRows: [8] }, ctx: processEidContext() })).rejects.toThrow(/PROCESS_EID_ROSTER_CONFLICT/u);
});

it("propagates cancellation without a lookup outcome", async () => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await expect(verifyRowTask.impl.run({ input: processEidRow, ctx: processEidContext(controller.signal) })).rejects.toThrow(/cancelled/u);
});

it("process-eid/duplicate — refuses a repeated transaction before any browser read", async () => {
  await expect(verifyRowTask.impl.run({ input: { ...processEidRow, conflictRows: [2] }, ctx: processEidContext() })).rejects.toThrow(/PROCESS_EID_ROSTER_CONFLICT/u);
});
it("process-eid/match — prefers the exact legal spelling over a similar lived name", async () => {
  const input = matchEmployeeTask.contract.input.parse({ row: { ...processEidRow, livedName: "Jordan Stone", legalName: "Jordan Stoney" }, lookup: { ...processEidLookup, ucpathName: "Jordan Stoney" } });
  expect(await matchEmployeeTask.impl.run({ input, ctx: processEidContext() })).toMatchObject({ nameMatch: "same", matchedAgainst: "legal" });
});
it("process-eid/transaction — refuses a different transaction even when its person matches", async () => {
  const input = matchEmployeeTask.contract.input.parse({ row: processEidRow, lookup: { ...processEidLookup, transactionNumber: "T009000002" } });
  await expect(matchEmployeeTask.impl.run({ input, ctx: processEidContext() })).rejects.toThrow(/PROCESS_EID_TRANSACTION_UNREADABLE/u);
});

it("publishes a separate result workbook with no ID for failed rows and preserves captured identities", async () => {
  const matched = ProcessEidRowResult.parse(await matchEmployeeTask.impl.run({
    input: matchEmployeeTask.contract.input.parse({ row: processEidRow, lookup: processEidLookup }), ctx: processEidContext(),
  }));
  const { livedName: _lived, legalName: _legal, transactionNumber: _transaction, conflictRows: _conflicts, ...sourceRow } = processEidRow;
  const roster = ReadProcessEidRoster.output.parse({ rows: [{ ...processEidRow, sourceOrder: 2 }], skipped: [{ ...sourceRow, rowId: "earlier-skipped", sourceOrder: 1, reason: "assigned-id" }], hasRows: true });
  const members = ProcessEidResult.shape.members.parse([{ state: "done", runId: "00000000-0000-4000-8000-000000000001", itemId: "00000000-0000-4000-8000-000000000003", output: { ...matched, row: roster.rows[0] } }]);
  const descriptor = compileWorkflow(processEidWorkflow).descriptor;
  const publish = descriptorRuntimeNodes(descriptor).find(node => node.id === "read-results");
  if (publish?.kind !== "child-run") throw new Error("missing publication task");
  const input = ProcessEidCanonicalValue.parse({ source: "roster", roster });
  const command = ReadWorkbookResult.input.parse(publish.bind({ input, outputs: { "read-roster": roster, members } }));
  expect("kind" in command).toBe(false);
  if ("kind" in command) throw new Error("Source roster must never be patched");
  expect(command.table.rows[1].values).toContain("10000001");
  expect(command.table.rows[1].values).toContain(processEidRow.rowId);
  expect(command.table.rows.map(row => row.values[4])).toEqual([1, 2]);
  const failed = ProcessEidResult.shape.members.parse([{ state: "failed", runId: "00000000-0000-4000-8000-000000000001", itemId: "00000000-0000-4000-8000-000000000003", failureId: "00000000-0000-4000-8000-000000000002" }]);
  const withheld = ReadWorkbookResult.input.parse(publish.bind({ input, outputs: { "read-roster": roster, members: failed } }));
  if ("kind" in withheld) throw new Error("Source roster must never be patched");
  expect(withheld.table.rows[1].values).not.toContain("10000001");
  expect(withheld.table.rows[1].values).toContain("failed");
  expect(withheld.table.rows[0].values[15]).toBe(ERROR_CATALOG.PROCESS_EID_ALREADY_ASSIGNED.text);
  const cancelled = ProcessEidResult.shape.members.parse([{ state: "cancelled", runId: failed[0].runId, itemId: failed[0].itemId,
    cancelledBy: "operator", reason: "synthetic cancellation" }]);
  const stopped = ReadWorkbookResult.input.parse(publish.bind({ input, outputs: { "read-roster": roster, members: cancelled } }));
  if ("kind" in stopped) throw new Error("Source roster must never be patched");
  expect(stopped.table.rows[1].values[12]).toBe("");
  expect(stopped.table.rows[1].values[15]).toBe(ERROR_CATALOG.PROCESS_EID_CANCELLED.text);
});

it.each([
  ["D\uFEFFSouza", "Maria D Souza", "different"],
  ["Maria D Souza", "D\uFEFFSouza", "different"],
  ["Ma\u200Bria Lee", "Ria Lee", "similar"],
  ["Ria Lee", "Ma\u200Bria Lee", "similar"],
  ["Ma\u00ADria Lee", "Ria Lee", "similar"],
  ["Ria Lee", "Ma\u00ADria Lee", "similar"],
  ["Ma1ria Lee", "Ria Lee", "different"],
  ["Ria Lee", "Ma1ria Lee", "different"],
  ["Ma.ria Lee", "Ria Lee", "different"],
  ["Ria Lee", "Ma.ria Lee", "different"],
  ["Maria D.Souza Lee", "Maria Lee", "different"],
  ["Maria Lee", "Maria D.Souza Lee", "different"],
  ["D‘Souza", "Maria D Souza", "different"],
  ["D`Souza", "Maria D Souza", "different"],
  ["D.Souza", "Maria D Souza", "different"],
  ["D/Souza", "Maria D Souza", "different"],
  ["D·Souza", "Maria D Souza", "different"],
  ["Li−Na", "Li Na Wang", "different"],
  ["Maria D Souza", "D.Souza", "different"],
  ["D/Souza, 123 !", "Maria D Souza", "different"],
  ["Ann Lee", "Amy Lim", "similar"],
  ["Maria Garcia", "Mario Garza", "similar"],
  ["Al Li", "Jo Wu", "similar"],
  ["Ann Lee", "David Amy Lim Smith", "similar"],
  ["Jose Garcia", "José Garcia", "similar"],
  ["Jo Lee", "Jordan Lee", "different"],
  ["Jordan Lee Jr", "Jordan Lee Sr", "similar"],
  ["O'Brien", "O'Brien", "different"],
  ["Anne-Marie", "Anne-Marie", "different"],
  ["Anne-Marie Lee", "Marie Lee", "different"],
  ["Anne-Marie Lee", "Anne Lee", "different"],
  ["Anne-Marie Lee", "Marie Anne Lee", "different"],
  ["Anne-Marie Lee", "Anne Marie Smith", "different"],
  ["Anne-Marie Lee", "Anne Marie Lee Sampleworker", "different"],
  ["Anne-Marie Lee", "Anne Marie-Lee", "different"],
  ["Anne-Marie", "Anne Marie", "different"],
  ["Jo O'Brien", "Jo Brien", "similar"],
])("withholds the ID for %s against %s", async (livedName, ucpathName, nameMatch) => {
  const input = matchEmployeeTask.contract.input.parse({ row: { ...processEidRow, livedName }, lookup: { ...processEidLookup, ucpathName } });
  const result = await matchEmployeeTask.impl.run({ input, ctx: processEidContext() });
  expect(result).toMatchObject({ state: "unresolved", nameMatch, emplId: null });
  const forged = { ...result, state: "found", emplId: "10000001", matchedAgainst: "lived" };
  expect(ProcessEidRowResult.safeParse(forged).success).toBe(false);
  expect(ProcessEidRowResult.safeParse({ ...forged, nameMatch: "same" }).success).toBe(false);
});

it.each(["Lee, Jordan Jr.", "Jordan Rae Lee", "Lee Jordan"])("accepts an exact subset of %s", async ucpathName => {
  const input = matchEmployeeTask.contract.input.parse({ row: { ...processEidRow, livedName: "Jordan Lee" }, lookup: { ...processEidLookup, ucpathName } });
  expect(await matchEmployeeTask.impl.run({ input, ctx: processEidContext() })).toMatchObject({ state: "found", nameMatch: "same", emplId: "10000001" });
});

it.each([
  ["Ma\u200Bria Lee", "Maria Lee"],
  ["Maria Lee", "Ma\u00ADria Lee"],
  ["Maria D\uFEFFSouza", "Maria DSouza"],
  ["Maria J. Lee", "Maria J Lee"],
  ["Maria\u00A0Lee", "Maria Lee"],
  ["(Bob) Lee", "Bob Lee"],
  ["Anne-Marie Lee", "Anne Marie Lee"],
  ["Anne Marie Lee", "Anne‑Marie Lee"],
  ["Anne—Marie Lee", "Anne-Marie Lee"],
  ["Jo O’Brien", "O'Brien, Jo"],
  ["Jo O‘Brien", "O'Brien,Jo"],
  ["Jo O`Brien", "O'Brien, Jo"],
  ["Jo O´Brien", "O'Brien, Jo"],
  ["Jo O′Brien", "O'Brien, Jo"],
  ["Jo O＇Brien", "O'Brien, Jo"],
  ["Jo OʹBrien", "O'Brien, Jo"],
  ["Li−Na Wang", "Li-Na Wang"],
])("publishes an ID for equivalent punctuation in %s and %s", async (livedName, ucpathName) => {
  const input = matchEmployeeTask.contract.input.parse({ row: { ...processEidRow, livedName }, lookup: { ...processEidLookup, ucpathName } });
  expect(await matchEmployeeTask.impl.run({ input, ctx: processEidContext() })).toMatchObject({ state: "found", nameMatch: "same", emplId: "10000001" });
});
