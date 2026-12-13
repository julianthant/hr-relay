// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { describe, it } from "vitest";
import { type DashboardClient } from "../../../src/dashboard/client/index.js";
import { hireReviewDecision } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { gateDecisionFor } from "../../../src/models/trust/gate-decisions.js";
import { SearchPersonMatchOutputSchema } from "../../../src/models/systems/ucpath/search-person-match.js";
import type { PendingCommand } from "../../../src/dashboard/surfaces/shared/actions/actions.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { IdentityGateDetailWireSchema, RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../src/models/dashboard/start-plan.js";
import { DashboardCommandRequestSchema, CommandResultSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import { createIdentityCeremonyFixtures, identityApprovalAction } from "../../support/helpers/dashboard/identity-ceremony-fixtures.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { authorityHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";
import { RUN, AT, NOTE, GATE_NODE, selectionAt, detailAt, logs } from "../../support/fixtures/dashboard/run-wiring-authority-fixtures.js";

const harness = authorityHarness(RUN, AT);

const CONFIRM = { title: "Approve this identity", body: "Approving binds the rest of this separation to this person.", confirmLabel: "Approve", tone: "neutral" } as const;

const fixtures = createIdentityCeremonyFixtures(AT, "10833507", "10203262", () => RUN);
function servedGate(packet: typeof fixtures.ONE_CLICK) {
  const gate = fixtures.gateDetail(packet);
  return IdentityGateDetailWireSchema.parse({ ...gate, order: 50, actions: [{ ...identityApprovalAction("Approve this person"), confirm: CONFIRM }] });
}
function gateClient(gate: ReturnType<typeof servedGate>, selected: LogSelection, sent: DashboardCommandRequest[]): DashboardClient {
  const open = detailAt(selected, selected.row.rowRevision, { gate: { state: "open", gateId: NOTE, nodeId: GATE_NODE, label: gate.label, openedAt: AT, revision: 1 }, availableSections: ["logs", "identity-gate"] });
  return { runDetail: async () => open, artifactUrl: (id: string) => `/artifacts/${id}`,
    runSection: async (_run: string, section: string) => section === "logs" ? logs() : RunDetailSectionResponseSchema.parse({ section: "identity-gate", payload: { state: "available", value: gate } }),
    executeCommand: async (raw: unknown) => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope);
      return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
  } as unknown as DashboardClient;
}

describe("served Logs decision authority", () => {
  it("offers a confirmation-bearing approval and dispatches its exact envelope only after the operator confirms", async () => {
    const gate = servedGate(fixtures.ONE_CLICK);
    const selected = selectionAt(3);
    const requested: { pending: PendingCommand; onConfirmed: () => void }[] = [];
    const sent: DashboardCommandRequest[] = [];
    const h = await harness(gateClient(gate, selected, sent), (pending, onConfirmed) => { requested.push({ pending, onConfirmed }); });
    await h.render(selected);
    const approve = gate.decision!.options[0];
    assert.ok(approve); assert.ok(h.state?.onDecision);
    await act(async () => h.state?.onDecision?.(gate.gateRef, approve, {}));
    assert.equal(sent.length, 0);
    assert.equal(requested.length, 1);
    const pending = requested[0].pending;
    assert.deepEqual(pending.action.confirm, CONFIRM);
    assert.deepEqual(pending.target, { runId: RUN, expectedVersion: 3 });
    assert.equal(pending.subject, "Separation 4502"); assert.equal(pending.traceId, String(selected.row.traceId)); assert.equal(pending.source, "run-detail");
    await act(async () => { requested[0].onConfirmed(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(sent.length, 1);
    const envelope = sent[0];
    assert.equal(envelope.commandId, pending.commandId);
    assert.equal(envelope.family, "gate");
    if (envelope.family === "gate") {
      assert.deepEqual(envelope.target, { runId: RUN, gateId: GATE_NODE, expectedVersion: 3 });
      assert.deepEqual(envelope.payload, { decision: "approved", gateRef: gate.gateRef, optionRef: gate.options[0].ref });
    }
  });

  it("answers a served hire-review arm with answer-gate-arm only after the operator confirms, carrying the picked row", async () => {
    const dropped = ["10000001", "10000002"].map(emplId => ({ emplId, name: emplId === "10000002" ? "Person, Fixture" : "Other, Person" }));
    const match = SearchPersonMatchOutputSchema.parse({ hits: dropped, confirmed: [], dropped: dropped.map(hit => ({ ...hit, reason: "Last name does not match" })) });
    const names = { firstName: "Fixture", middleName: "", lastName: "Person", preferredFirstName: "", preferredMiddleName: "", preferredLastName: "", ssn: null };
    const decision = hireReviewDecision("new-hire", match, names, { arms: gateDecisionFor("onboarding", "hire-review").arms, gateId: "hire-review", expectedVersion: 3 });
    assert.ok(decision !== undefined);
    const selected = selectionAt(3);
    const open = detailAt(selected, 3, { gate: { state: "open", gateId: NOTE, nodeId: "hire-review", label: "Review the hire", openedAt: AT, revision: 1, decision } });
    const [existing, newHire] = decision.options;
    assert.ok(existing && newHire);
    let previous: Awaited<ReturnType<typeof harness>> | undefined;
    async function answer(option: NonNullable<typeof existing>, picked: { candidate?: string }) {
      await act(async () => previous?.unmount());
      const sent: DashboardCommandRequest[] = [], requested: { pending: PendingCommand; onConfirmed: () => void }[] = [];
      const client = { runDetail: async () => open, artifactUrl: (id: string) => `/artifacts/${id}`, runSection: async () => logs(),
        executeCommand: async (raw: unknown) => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope);
          return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: "hire-review" }] }); },
      } as unknown as DashboardClient;
      const h = await harness(client, (pending, onConfirmed) => { requested.push({ pending, onConfirmed }); });
      previous = h;
      await h.render(selected);
      await act(async () => h.state?.onDecision?.(NOTE, option, picked));
      assert.equal(sent.length, 0, "nothing is sent before the confirmation");
      if (requested.length === 0) return undefined;
      assert.deepEqual(requested[0].pending.action.confirm, option.confirm);
      await act(async () => { requested[0].onConfirmed(); await new Promise(resolve => setTimeout(resolve, 0)); });
      assert.equal(sent.length, 1);
      const [envelope] = sent;
      assert.ok(envelope?.family === "gate" && envelope.type === "answer-gate-arm");
      assert.deepEqual(envelope.target, { runId: RUN, gateId: "hire-review", expectedVersion: 3 });
      return envelope.payload;
    }
    assert.equal(await answer(existing, {}), undefined, "Use existing employee needs a picked row");
    assert.deepEqual(await answer(newHire, {}), { arm: "new-hire" });
    assert.deepEqual(await answer(existing, { candidate: "10000002" }), { arm: "existing-person", rowId: "10000002" });
  });
  it("carries the chosen candidate through confirmation", async () => {
    const gate = servedGate(fixtures.CHOOSE);
    const selected = selectionAt(3);
    const requested: (() => void)[] = [];
    const sent: DashboardCommandRequest[] = [];
    const h = await harness(gateClient(gate, selected, sent), (_pending, onConfirmed) => { requested.push(onConfirmed); });
    await h.render(selected);
    const approve = gate.decision!.options[0];
    assert.ok(approve); assert.equal(approve.input?.kind, "candidate");
    await act(async () => h.state?.onDecision?.(gate.gateRef, approve, { candidate: gate.options[1].ref }));
    assert.equal(sent.length, 0);
    await act(async () => { requested[0](); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(sent.length, 1);
    if (sent[0].family === "gate") assert.deepEqual(sent[0].payload, { decision: "approved", gateRef: gate.gateRef, optionRef: gate.options[1].ref });
  });

  it("looks a typed Employee ID up through a start plan that replaces the run, never a gate answer", async () => {
    const chosen = servedGate(fixtures.CHOOSE);
    const pick = chosen.decision?.options[0];
    assert.ok(pick?.input?.kind === "candidate");
    const correction = { inputField: "operatorEmployeeId", label: "Employee ID", placeholder: "8 digits", pattern: "^10\\d{6}$", expectedVersion: 3,
      confirm: { title: "Look up this Employee ID", confirmLabel: "Look up", tone: "neutral" as const },
      request: StartPlanRequestSchema.parse({ workflowId: "separations", dryRun: true, browserMode: "headless", captureBrowserScreenshots: false, submissions: [{}],
        selectedStepKeys: ["identity-check"], rerunSource: { runId: RUN, expectedVersion: 3, intent: "rerun", selectedStepKeys: ["identity-check"],
          gateCorrection: { gateId: GATE_NODE, inputField: "operatorEmployeeId" } } }) };
    const lookupPick = { ...pick, input: { ...pick.input, table: { ...pick.input.table, typed: { label: "Employee ID", placeholder: "8 digits", pattern: "^10\\d{6}$", lookup: true as const } } } };
    const gate = IdentityGateDetailWireSchema.parse({ ...chosen, correction, decision: { ...chosen.decision, options: [lookupPick, ...(chosen.decision?.options.slice(1) ?? [])] } });
    const selected = selectionAt(3);
    const sent: DashboardCommandRequest[] = [], planned: unknown[] = [], requested: { pending: PendingCommand; onConfirmed: () => void }[] = [];
    const client = { ...gateClient(gate, selected, sent), submitStartPlan: async (input: unknown) => {
      const request = StartPlanRequestSchema.parse(input); planned.push(request);
      return StartPlanWireSchema.parse({ wireVersion: 1, startPlanId: NOTE, workflowId: "separations", expectedVersion: 1,
        expiresAt: "2026-08-03T13:00:00.000Z", dryRun: request.dryRun, browserMode: request.browserMode, captureBrowserScreenshots: request.captureBrowserScreenshots,
        priority: "interactive", plannedBy: "local-operator", configSnapshotId: NOTE, rerun: { source: request.rerunSource, warnings: [], warningDigest: "a".repeat(64) },
        fingerprints: Object.fromEntries(["descriptorFingerprint", "configFingerprint", "ingressSchemaHash", "canonicalInputSchemaHash", "inputFingerprint"].map(key => [key, "a".repeat(64)])),
        planned: [{ logicalKey: RUN, title: "Separation 4502", matchKey: "4502" }], refused: [] });
    } };
    const h = await harness(client, (pending, onConfirmed) => { requested.push({ pending, onConfirmed }); });
    await h.render(selected);
    const option = gate.decision?.options[0];
    assert.ok(option);
    await act(async () => { h.state?.onDecision?.(gate.gateRef, option, { typed: " 10800002 " }); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(sent.length, 0);
    assert.equal(planned.length, 1);
    const request = StartPlanRequestSchema.parse(planned[0]);
    assert.deepEqual(request.submissions, [{ operatorEmployeeId: "10800002" }]);
    assert.deepEqual(request.rerunSource?.gateCorrection, { gateId: GATE_NODE, inputField: "operatorEmployeeId" });
    assert.equal(requested.length, 1);
    assert.deepEqual(requested[0].pending.action.confirm, correction.confirm);
    assert.equal(JSON.stringify(requested[0].pending).includes("10800002"), false, "the confirm dialog carries no typed digits");
    await act(async () => { requested[0].onConfirmed(); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].family, "start");
    assert.ok(sent.every(envelope => envelope.family !== "gate"));
  });
  it("sends nothing for a typed Employee ID when the gate serves no lookup", async () => {
    const gate = servedGate(fixtures.CHOOSE);
    const selected = selectionAt(3);
    const sent: DashboardCommandRequest[] = [], requested: unknown[] = [];
    const h = await harness(gateClient(gate, selected, sent), pending => { requested.push(pending); });
    await h.render(selected);
    const option = gate.decision?.options[0];
    assert.ok(option);
    await act(async () => { h.state?.onDecision?.(gate.gateRef, option, { typed: "10800002" }); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.deepEqual([sent.length, requested.length], [0, 0]);
  });
  it("sends nothing when a newer row revision supersedes the confirmed gate", async () => {
    const gate = servedGate(fixtures.ONE_CLICK);
    const selected = selectionAt(3);
    const requested: (() => void)[] = [];
    const sent: DashboardCommandRequest[] = [];
    const h = await harness(gateClient(gate, selected, sent), (_pending, onConfirmed) => { requested.push(onConfirmed); });
    await h.render(selected);
    await act(async () => h.state?.onDecision?.(gate.gateRef, gate.decision!.options[0], {}));
    await h.render(selectionAt(4));
    await act(async () => { requested[0](); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(sent.length, 0);
    assert.deepEqual(h.outcomes.map(outcome => [outcome.kind, outcome.kind === "refused" ? outcome.reason : undefined]), [["refused", "not-attempted"]]);
  });
  it("never dispatches a confirmation-bearing approval without a confirmation port", async () => {
    const gate = servedGate(fixtures.ONE_CLICK);
    const selected = selectionAt(3);
    const sent: DashboardCommandRequest[] = [];
    const h = await harness(gateClient(gate, selected, sent));
    await h.render(selected);
    assert.ok(h.state?.onDecision); assert.ok(gate.decision!.options[0]);
    await act(async () => h.state?.onDecision?.(gate.gateRef, gate.decision!.options[0], {}));
    assert.equal(sent.length, 0);
  });
  it("refuses a retained confirmation callback after its hook owner unmounts", async () => {
    const gate = servedGate(fixtures.ONE_CLICK);
    const selected = selectionAt(3);
    const requested: (() => void)[] = [];
    const sent: DashboardCommandRequest[] = [];
    const h = await harness(gateClient(gate, selected, sent), (_pending, onConfirmed) => { requested.push(onConfirmed); });
    await h.render(selected);
    await act(async () => h.state?.onDecision?.(gate.gateRef, gate.decision!.options[0], {}));
    assert.equal(requested.length, 1);
    await act(async () => h.unmount());
    await act(async () => { requested[0](); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(sent.length, 0);
    assert.deepEqual(h.outcomes.map(outcome => [outcome.kind, outcome.kind === "refused" ? outcome.reason : undefined]), [["refused", "not-attempted"]]);
  });
  it("offers a name-mismatch gate as a pick and never a rejection", () => {
    const pick = servedGate(fixtures.NAME_MISMATCH).decision;
    assert.equal(pick?.type, "pick-person"); assert.equal(pick.options[0]?.input?.kind, "candidate");
    assert.deepEqual(pick.options.filter(option => option.id === "reject"), []);
  });
  it("offers no answer while the panel is ahead of the queue row, and offers it once they agree", async () => {
    const gate = servedGate(fixtures.ONE_CLICK);
    const selected = selectionAt(3);
    const h = await harness(gateClient(gate, selected, []));
    await h.render(selected);
    assert.ok(h.state?.onDecision, "level with the row, the decision is offered");
    const ahead = { ...selected, row: { ...selected.row, rowRevision: selected.row.rowRevision.valueOf() - 1 } } as LogSelection;
    await h.render(ahead);
    assert.equal(h.state?.state, "loaded");
    assert.equal(h.state?.onDecision, undefined, "the panel is ahead of this row, whose revision every answer is checked against");
  });

});

describe("a panel that arrives before its day admits", () => {
  it("offers no gate answer until the day is admitted, and holds a decision made through a handler kept from before", async () => {
    const gate = servedGate(fixtures.ONE_CLICK);
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], confirmations: (() => void)[] = [];
    const h = await harness(gateClient(gate, selected, sent), (_pending, send) => confirmations.push(send));
    await h.render(selected);
    const kept = h.state?.onDecision; assert.ok(kept, "with the day admitted the decision is offered");

    h.day = { state: "loading" }; await h.render(selected);
    assert.equal(h.state?.state, "loaded", "the matching panel is shown");
    assert.equal(h.state?.onDecision, undefined); assert.equal(h.state?.onChildRetry, undefined);
    assert.equal(h.state?.onBatchMemberRetry, undefined); assert.equal(h.state?.onUcpathDecision, undefined);
    const approve = gate.decision?.options[0]; assert.ok(approve);
    await act(async () => kept(gate.gateRef, approve, {}));
    assert.equal(confirmations.length, 0, "a kept handler opens no confirmation"); assert.equal(sent.length, 0);
    h.day = { state: "loaded", value: FIXTURE_DAY_WIRE }; await h.render(selected);
    assert.ok(h.state?.onDecision, "the admitted day offers the decision");
    await act(async () => h.state?.onDecision?.(gate.gateRef, approve, {}));
    assert.equal(confirmations.length, 1);

    h.day = { state: "loading" }; await h.render(selected);
    await act(async () => { confirmations[0](); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.deepEqual(sent, []); assert.equal(h.outcomes.at(-1)?.kind, "refused");
  });

});
