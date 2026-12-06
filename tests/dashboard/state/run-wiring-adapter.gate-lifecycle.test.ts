// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { describe, it, vi } from "vitest";
import type { DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardCommandBindingProvider } from "../../../src/dashboard/state/client-context.js";
import { useRunWiring, ROW_REVISION_WAIT_MS } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { LogSample } from "../../../src/dashboard/surfaces/run-detail/logs/log-sample.js";
import { RunDetailWireSchema, RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import { CommandExecutor, type CommandOutcome } from "../../../src/dashboard/app/commands/command-executor.js";
import { CommandResultSchema, DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { AT, GATE_NODE, NOTE, RUN, detail, identityFixtures, page, selection } from "../../support/helpers/dashboard/run-wiring-logs-fixtures.js";
import { TipClient, commandBindingFixture, refused, serveRows } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";
import { runWiringRoots } from "../../support/helpers/dashboard/run-wiring-harness.js";

const openRoot = runWiringRoots({ animationFrames: true });

async function mount(element: ReturnType<typeof createElement>) {
  const root = openRoot();
  await act(async () => root.render(element));
  return root;
}

describe("served Logs wiring", () => {
  it("settles supported candidate approval only after matching readback and replays the same command", async () => {
    const h = commandBindingFixture();
    const fixtures = identityFixtures(AT, "10833507", "10203262", () => RUN);
    const gate = fixtures.gateDetail(fixtures.CHOOSE);
    const selected = { ...selection(), row: { ...selection().row, rowRevision: RowRevisionSchema.parse(3) } };
    const open = RunDetailWireSchema.parse({ ...detail(selected), gate: { state: "open", gateId: NOTE, nodeId: GATE_NODE, label: gate.label, openedAt: AT, revision: 1 }, availableSections: ["logs", "identity-gate"] });
    let matched = false;
    const sent: DashboardCommandRequest[] = [];
    const feedback: CommandOutcome[] = [];
    let refreshed = 0;
    const client: DashboardClient = { ...h.client,
      runDetail: async () => matched ? RunDetailWireSchema.parse({ ...open, rowRevision: 4, gate: { state: "resolved", gateId: NOTE, nodeId: GATE_NODE,
        label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: 2 } }) : open,
      runSection: async (_run, section) => RunDetailSectionResponseSchema.parse(section === "logs" ? { section: "logs", payload: page() }
        : { section: "identity-gate", payload: { state: "available", value: gate } }),
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope); return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId,
        affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
    };
    const scope = { ...h.binding.scope, client };
    const binding: DashboardCommandBinding = { ...h.binding, scope, executor: new CommandExecutor(() => scope), feedback: outcome => { feedback.push(outcome); },
      authority: { ...h.binding.authority, epoch: { ...h.binding.authority.epoch, client }, dayState: { ...h.binding.authority.dayState, refresh: () => { refreshed++; } } } };
    let state: ReturnType<typeof useRunWiring> | undefined;
    function Probe() { state = useRunWiring(client, selected, binding); return null; }
    await serveRows(binding.authority.dayState.rows, client, RUN);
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
    const h = commandBindingFixture();
    const fixtures = identityFixtures(AT, "10833507", "10203262", () => RUN);
    const gate = fixtures.gateDetail(fixtures.ONE_CLICK);
    const selected = { ...selection(), row: { ...selection().row, rowRevision: RowRevisionSchema.parse(3), title: "Generic run title" } };
    const open = RunDetailWireSchema.parse({ ...detail(selected), gate: { state: "open", gateId: NOTE, nodeId: GATE_NODE, label: gate.label, openedAt: AT, revision: 1 }, availableSections: ["logs", "identity-gate"] });
    const sent: DashboardCommandRequest[] = [];
    const outcomes: CommandOutcome[] = [];
    let matched = false, refreshed = 0;
    const client: DashboardClient = { ...h.client, runDetail: async () => matched ? RunDetailWireSchema.parse({ ...open, rowRevision: 4, gate: { state: "resolved", gateId: NOTE,
      nodeId: GATE_NODE, label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: 2 } }) : open,
      runSection: async (_run, section) => RunDetailSectionResponseSchema.parse(section === "logs" ? { section: "logs", payload: page() }
        : { section: "identity-gate", payload: { state: "available", value: gate } }),
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope);
        return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
    };
    const scope = { ...h.binding.scope, client };
    const binding: DashboardCommandBinding = { ...h.binding, scope, executor: new CommandExecutor(() => scope), feedback: outcome => { outcomes.push(outcome); },
      authority: { ...h.binding.authority, epoch: { ...h.binding.authority.epoch, client }, dayState: { ...h.binding.authority.dayState, refresh: () => { refreshed++; } } } };
    await serveRows(binding.authority.dayState.rows, client, RUN);
    const root = await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding,
      children: createElement(LogSample, { selection: selected }) }) }));
    const block = document.querySelector('form[aria-label="Is this the right person?"]'); assert.ok(block);
    const text = block.textContent ?? "";
    for (const target of [gate.options[0].maskedEid, gate.options[0].displayName, gate.options[0].origin]) assert.ok(text.includes(target), target);
    assert.ok(text.includes(gate.reason), gate.reason);
    for (const comparison of gate.comparisons) for (const basis of [comparison.label, comparison.request, comparison.ucpath]) assert.ok(text.includes(basis), basis);
    assert.doesNotMatch(text, /\d{8}/u);
    assert.equal(sent.length, 0); assert.equal(refreshed, 0);
    const review = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Review"); assert.ok(review);
    await act(async () => { review.click(); await new Promise(resolve => setTimeout(resolve, 10)); });
    assert.ok(document.activeElement?.contains(block)); assert.equal(document.activeElement?.getAttribute("tabindex"), "-1");
    assert.equal(sent.length, 0);
    const approve = [...block.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === gate.decision!.options[0].label); assert.ok(approve); assert.equal(approve.disabled, false);
    await act(async () => approve.click());
    assert.equal(sent.length, 1); assert.equal(outcomes.at(-1)?.kind, "uncertain"); assert.equal(refreshed, 0);
    const envelope = sent[0]; assert.equal(envelope.family, "gate");
    if (envelope.family === "gate") assert.deepEqual(envelope.payload, { decision: "approved", gateRef: gate.gateRef, optionRef: gate.options[0].ref });
    matched = true;
    const replay = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Replay exact decision"); assert.ok(replay);
    vi.useFakeTimers();
    try {
      await act(async () => replay.click());
      assert.equal(outcomes.at(-1)?.kind, "confirmed"); assert.equal(refreshed, 0); assert.deepEqual(sent[1], envelope);
      const replacement: DashboardCommandBinding = { ...binding, scope: { ...scope } };
      await act(async () => root.render(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding: replacement,
        children: createElement(LogSample, { selection: selected }) }) })));
      await act(async () => { vi.advanceTimersByTime(ROW_REVISION_WAIT_MS * 2); });
      assert.equal(refreshed, 0);
    } finally { vi.useRealTimers(); }
  });
  it("keeps refusal feedback and permits only an explicit corrected approval in the mounted Logs panel", async () => {
    const h = commandBindingFixture();
    const fixtures = identityFixtures(AT, "10833507", "10203262", () => RUN);
    const gate = fixtures.gateDetail(fixtures.CHOOSE);
    const selected = { ...selection(), row: { ...selection().row, rowRevision: RowRevisionSchema.parse(3) } };
    const open = RunDetailWireSchema.parse({ ...detail(selected), gate: { state: "open", gateId: NOTE, nodeId: GATE_NODE, label: gate.label, openedAt: AT, revision: 1 }, availableSections: ["logs", "identity-gate"] });
    const sent: DashboardCommandRequest[] = [];
    const client: DashboardClient = { ...h.client, runDetail: async () => open,
      runSection: async (_run, section) => RunDetailSectionResponseSchema.parse(section === "logs" ? { section: "logs", payload: page() }
        : { section: "identity-gate", payload: { state: "available", value: gate } }),
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope);
        return CommandResultSchema.parse({ state: "rejected", commandId: envelope.commandId, code: "policy-refused", message: "Current decision refused" }); },
    };
    const scope = { ...h.binding.scope, client };
    const binding: DashboardCommandBinding = { ...h.binding, scope, executor: new CommandExecutor(() => scope), feedback: () => undefined,
      authority: { ...h.binding.authority, epoch: { ...h.binding.authority.epoch, client }, dayState: { ...h.binding.authority.dayState, refresh: () => { throw new Error("refusal must not invent changed authority"); } } } };
    await serveRows(binding.authority.dayState.rows, client, RUN);
    await mount(createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding,
      children: createElement(LogSample, { selection: selected }) }) }));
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
    const h = commandBindingFixture();
    const fixtures = identityFixtures(AT, "10833507", "10203262", () => RUN);
    const firstGate = fixtures.gateDetail(fixtures.ONE_CLICK);
    const secondGate = fixtures.gateDetail(fixtures.ONE_CLICK, { gateRef: "00000000-0000-4000-8000-0000000000a2", expectedVersion: 5,
      actions: firstGate.actions.map(action => ({ ...action, expectedVersion: 5 })) });
    const gates = [firstGate, secondGate], nodes = [GATE_NODE, "second-gate"];
    const selected = { ...selection(), row: { ...selection().row, rowRevision: RowRevisionSchema.parse(3) } };
    let gateIndex = 0, resolved = false, refreshed = 0;
    const sent: DashboardCommandRequest[] = [], outcomes: CommandOutcome[] = [];
    const client: DashboardClient = { ...h.client,
      runDetail: async () => { const gate = gates[gateIndex]; return RunDetailWireSchema.parse({ ...detail(selected), rowRevision: gate.expectedVersion + (resolved ? 1 : 0),
        gate: resolved ? { state: "resolved", gateId: NOTE, nodeId: nodes[gateIndex], label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: gateIndex * 2 + 2 }
          : { state: "open", gateId: NOTE, nodeId: nodes[gateIndex], label: gate.label, openedAt: AT, revision: gateIndex * 2 + 1 }, availableSections: ["logs", "identity-gate"] }); },
      runSection: async (_run, name) => RunDetailSectionResponseSchema.parse(name === "logs" ? { section: "logs", payload: page() }
        : { section: "identity-gate", payload: { state: "available", value: gates[gateIndex] } }),
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); assert.equal(envelope.family, "gate");
        if (envelope.family !== "gate") throw new Error("gate required"); sent.push(envelope); resolved = true;
        return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: envelope.target.gateId }] }); },
    };
    const scope = { ...h.binding.scope, client };
    const binding: DashboardCommandBinding = { ...h.binding, scope, executor: new CommandExecutor(() => scope), feedback: outcome => { outcomes.push(outcome); },
      authority: { ...h.binding.authority, epoch: { ...h.binding.authority.epoch, client }, dayState: { ...h.binding.authority.dayState, refresh: () => { refreshed++; } } } };
    const panel = (next: LogSelection) => createElement(TipClient, { client, children: createElement(DashboardCommandBindingProvider, { binding,
      children: createElement(LogSample, { selection: next }) }) });
    const approve = () => { const control = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === firstGate.decision!.options[0].label); assert.ok(control); return control; };
    await serveRows(binding.authority.dayState.rows, client, RUN);
    const root = await mount(panel(selected)); await act(async () => approve().click());
    assert.equal(sent.length, 1); assert.equal(outcomes[0].kind, "confirmed"); assert.equal(refreshed, 0); assert.equal(approve().disabled, true);
    gateIndex = 1; resolved = false;
    await serveRows(binding.authority.dayState.rows, client, RUN);
    await act(async () => root.render(panel({ ...selected, row: { ...selected.row, rowRevision: RowRevisionSchema.parse(5) } })));
    assert.equal(approve().disabled, false); assert.equal(sent.length, 1); assert.doesNotMatch(document.body.textContent ?? "", /Decision confirmed/);
    await act(async () => approve().click());
    assert.equal(sent.length, 2); assert.equal(outcomes[1].kind, "confirmed"); assert.equal(refreshed, 0); assert.notEqual(sent[0].commandId, sent[1].commandId);
    for (const [index, envelope] of sent.entries()) { assert.equal(envelope.family, "gate"); if (envelope.family === "gate") assert.deepEqual(envelope.target,
      { runId: RUN, gateId: nodes[index], expectedVersion: index === 0 ? 3 : 5 }); }
  });
});
