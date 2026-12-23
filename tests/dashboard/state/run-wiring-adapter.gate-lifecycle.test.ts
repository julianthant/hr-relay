// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { describe, it, vi } from "vitest";
import { useRunWiring } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { ROW_REVISION_WAIT_MS } from "../../../src/dashboard/state/row-wait.js";
import { RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import type { CommandOutcome } from "../../../src/dashboard/app/commands/command-executor.js";
import { CommandResultSchema, DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import { AT, GATE_NODE, NOTE, RUN, detail, gateSelection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { mountedGateHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";

const prepareGate = mountedGateHarness();

describe("served Logs wiring", () => {
  it("settles supported candidate approval only after matching readback and replays the same command", async () => {
    const { gate, selected, open, bind, mount } = prepareGate("CHOOSE");
    let matched = false;
    const sent: DashboardCommandRequest[] = [];
    const feedback: CommandOutcome[] = [];
    let refreshed = 0;
    const { client, binding, serve } = bind({
      runDetail: async () => matched ? RunDetailWireSchema.parse({ ...open, rowRevision: 4, gate: { state: "resolved", gateId: NOTE, nodeId: GATE_NODE,
        label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: 2 } }) : open,
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope); return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId,
        affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
      feedback: outcome => { feedback.push(outcome); },
      refresh: () => { refreshed++; },
    });
    let state: ReturnType<typeof useRunWiring> | undefined;
    function Probe() { state = useRunWiring(client, selected, binding); return null; }
    await serve();
    await mount(createElement(Probe));
    const approve = gate.decision!.options[0]; assert.ok(approve); assert.ok(state?.onDecision);
    await act(async () => state?.onDecision?.(gate.gateRef, approve, { candidate: gate.options[1].ref }));
    assert.equal(sent.length, 1); assert.equal(state?.command?.state, "uncertain"); assert.equal(refreshed, 0);
    assert.equal(feedback[0]?.kind, "uncertain"); assert.equal(state?.onDecision, undefined);
    const envelope = sent[0]; assert.equal(envelope.family, "gate");
    if (envelope.family === "gate") {
      assert.deepEqual(envelope.target, { runId: RUN, gateId: GATE_NODE, expectedVersion: 3 });
      assert.deepEqual(envelope.payload, { decision: "approved", gateRef: gate.gateRef, optionRef: gate.options[1].ref });
    }
    matched = true; assert.ok(state?.replay);
    vi.useFakeTimers();
    try {
      await act(async () => state?.replay?.());
      assert.equal(sent.length, 2); assert.deepEqual(sent[1], envelope); assert.equal(feedback.at(-1)?.kind, "confirmed"); assert.equal(refreshed, 0);
      await act(async () => { vi.advanceTimersByTime(ROW_REVISION_WAIT_MS - 1); }); assert.equal(refreshed, 0);
      await act(async () => { vi.advanceTimersByTime(1); }); assert.equal(refreshed, 1);
    } finally { vi.useRealTimers(); }
  });
  it("shows exact one-click target and served basis before approval, then requires matched readback", async () => {
    const baseSelection = gateSelection();
    const { gate, selected, open, bind, mount } = prepareGate("ONE_CLICK", { ...baseSelection, row: { ...baseSelection.row, title: "Generic run title" } });
    const sent: DashboardCommandRequest[] = [];
    const outcomes: CommandOutcome[] = [];
    let matched = false, refreshed = 0;
    const { binding, serve, scope, panel } = bind({
      runDetail: async () => matched ? RunDetailWireSchema.parse({ ...open, rowRevision: 4, gate: { state: "resolved", gateId: NOTE,
      nodeId: GATE_NODE, label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: 2 } }) : open,
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope);
        return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
      feedback: outcome => { outcomes.push(outcome); },
      refresh: () => { refreshed++; },
    });
    await serve();
    const root = await mount(panel(selected));
    const block = document.querySelector('form[aria-label="Is this the right person?"]'); assert.ok(block);
    const text = block.textContent ?? "";
    for (const target of [gate.options[0].maskedEid, gate.options[0].displayName, gate.options[0].origin]) assert.ok(text.includes(target), target);
    assert.ok(text.includes(gate.reason), gate.reason);
    for (const comparison of gate.comparisons) for (const basis of [comparison.label, comparison.request, comparison.ucpath]) assert.ok(text.includes(basis), basis);
    assert.doesNotMatch(text, /\d{8}/u);
    assert.equal(sent.length, 0); assert.equal(refreshed, 0);
    assert.equal([...document.querySelectorAll("header button")].some(button => button.textContent === "Review"), false);
    assert.equal(sent.length, 0);
    const approve = [...block.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === gate.decision!.options[0].label); assert.ok(approve); assert.equal(approve.disabled, false);
    await act(async () => approve.click());
    assert.equal(sent.length, 1); assert.equal(outcomes.at(-1)?.kind, "uncertain"); assert.equal(refreshed, 0);
    const envelope = sent[0]; assert.equal(envelope.family, "gate");
    if (envelope.family === "gate") assert.deepEqual(envelope.payload, { decision: "approved", gateRef: gate.gateRef, optionRef: gate.options[0].ref });
    matched = true;
    const replay = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === "Send the same answer again");
    assert.ok(replay);
    vi.useFakeTimers();
    try {
      await act(async () => replay.click());
      assert.equal(outcomes.at(-1)?.kind, "confirmed"); assert.equal(refreshed, 0); assert.deepEqual(sent[1], envelope);
      const replacement: DashboardCommandBinding = { ...binding, scope: { ...scope } };
      await act(async () => root.render(panel(selected, replacement)));
      await act(async () => { vi.advanceTimersByTime(ROW_REVISION_WAIT_MS * 2); });
      assert.equal(refreshed, 0);
    } finally { vi.useRealTimers(); }
  });
  it("keeps refusal feedback and permits only an explicit corrected approval in the mounted Logs panel", async () => {
    const { gate, selected, bind, mount } = prepareGate("CHOOSE");
    const sent: DashboardCommandRequest[] = [];
    const { serve, panel } = bind({
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope);
        return CommandResultSchema.parse({ state: "rejected", commandId: envelope.commandId, code: "policy-refused", message: "Current decision refused" }); },
      refresh: () => { throw new Error("refusal must not invent changed authority"); },
    });
    await serve();
    await mount(panel(selected));
    const approve = () => { const node = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === gate.decision!.options[0].label); assert.ok(node); return node; };
    async function choose(index: number) {
      const radio = document.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]; assert.ok(radio); await act(async () => radio.click());
      assert.equal(approve().disabled, false); await act(async () => approve().click());
    }
    await choose(0);
    assert.equal(sent.length, 1); assert.match(document.body.textContent ?? "", /That was refused/); assert.equal(approve().disabled, false);
    await act(async () => {}); assert.equal(sent.length, 1);
    await choose(1);
    assert.equal(sent.length, 2); assert.notEqual(sent[0].commandId, sent[1].commandId);
    for (const [index, envelope] of sent.entries()) {
      assert.equal(envelope.family, "gate");
      if (envelope.family === "gate") assert.deepEqual(envelope.payload, { decision: "approved", gateRef: gate.gateRef, optionRef: gate.options[index].ref });
    }
  });
  it("releases a confirmed gate lock when the same run reaches its next authoritative gate", async () => {
    const { fixtures, gate: firstGate, selected, bind, mount } = prepareGate("ONE_CLICK");
    const secondGate = fixtures.gateDetail(fixtures.ONE_CLICK, { gateRef: "00000000-0000-4000-8000-0000000000a2", expectedVersion: 5,
      actions: firstGate.actions.map(action => ({ ...action, expectedVersion: 5 })) });
    const gates = [firstGate, secondGate], nodes = [GATE_NODE, "second-gate"];
    let gateIndex = 0, resolved = false, refreshed = 0;
    const sent: DashboardCommandRequest[] = [], outcomes: CommandOutcome[] = [];
    const { serve, panel } = bind({
      runDetail: async () => { const gate = gates[gateIndex]; return RunDetailWireSchema.parse({ ...detail(selected), rowRevision: gate.expectedVersion + (resolved ? 1 : 0),
        gate: resolved ? { state: "resolved", gateId: NOTE, nodeId: nodes[gateIndex], label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: gateIndex * 2 + 2 }
          : { state: "open", gateId: NOTE, nodeId: nodes[gateIndex], label: gate.label, openedAt: AT, revision: gateIndex * 2 + 1 }, availableSections: ["logs", "identity-gate"] }); },
      gateForRun: () => gates[gateIndex],
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); assert.equal(envelope.family, "gate");
        if (envelope.family !== "gate") throw new Error("gate required"); sent.push(envelope); resolved = true;
        return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: envelope.target.gateId }] }); },
      feedback: outcome => { outcomes.push(outcome); },
      refresh: () => { refreshed++; },
    });
    const approve = () => { const control = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === firstGate.decision!.options[0].label); assert.ok(control); return control; };
    await serve();
    const root = await mount(panel(selected)); await act(async () => approve().click());
    assert.equal(sent.length, 1); assert.equal(outcomes[0].kind, "confirmed"); assert.equal(refreshed, 0); assert.equal(approve().disabled, true);
    gateIndex = 1; resolved = false;
    await serve();
    await act(async () => root.render(panel({ ...selected, row: { ...selected.row, rowRevision: RowRevisionSchema.parse(5) } })));
    assert.equal(approve().disabled, false);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(document.body.textContent ?? "", /Answer sent\./);
    await act(async () => approve().click());
    assert.equal(sent.length, 2); assert.equal(outcomes[1].kind, "confirmed"); assert.equal(refreshed, 0); assert.notEqual(sent[0].commandId, sent[1].commandId);
    for (const [index, envelope] of sent.entries()) { assert.equal(envelope.family, "gate"); if (envelope.family === "gate") assert.deepEqual(envelope.target,
      { runId: RUN, gateId: nodes[index], expectedVersion: index === 0 ? 3 : 5 }); }
  });
});

it.each(["Sample dashboard is read-only.", "Dashboard environment is unavailable."])("keeps a pending served decision inspectable under %s and restores installed answers", async readOnlyReason => {
  const { gate, selected, bind, mount } = prepareGate("ONE_CLICK");
  const sent: DashboardCommandRequest[] = [];
  const { binding, serve, panel } = bind({
    executeCommand: async raw => {
      const request = DashboardCommandRequestSchema.parse(raw);
      sent.push(request);
      return CommandResultSchema.parse({ state: "rejected", commandId: request.commandId, code: "policy-refused", message: "Synthetic refusal" });
    },
  });
  await serve();
  const blocked = { ...binding, scope: { ...binding.scope, readOnlyReason } };
  const root = await mount(panel(selected, blocked));
  const approval = () => {
    const form = document.querySelector('form[aria-label="Is this the right person?"]');
    assert.ok(form);
    assert.match(form.textContent ?? "", new RegExp(gate.options[0].displayName));
    const button = [...form.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === gate.decision?.options[0].label);
    assert.ok(button);
    return button;
  };
  assert.equal(approval().disabled, true);
  await act(async () => approval().click());
  assert.equal(sent.length, 0);
  await act(async () => root.render(panel(selected)));
  assert.equal(approval().disabled, false);
  await act(async () => approval().click());
  assert.equal(sent.length, 1);
});
