// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { describe, it } from "vitest";
import { useRunWiring } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { RunDetailWireSchema, RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import type { CommandOutcome } from "../../../src/dashboard/app/commands/command-executor.js";
import { CommandResultSchema, DashboardCommandRequestSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { AT, GATE_NODE, NOTE, OTHER, RUN, detail, gateSelection, openIdentityGate, page, runIdentityFixtures, selection } from "../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { mountedGateHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";

const prepareGate = mountedGateHarness();

describe("served Logs wiring", () => {
  for (const transition of ["identical", "command-revision", "run-roundtrip", "keyed-run-roundtrip", "unmounted", "foreign-scope"] as const) it(`isolates pending command ownership and feedback through ${transition} replacement`, async () => {
    const { gate, selected, open, bind, mount } = prepareGate("ONE_CLICK");
    const resolved = RunDetailWireSchema.parse({ ...open, rowRevision: 4, availableSections: ["logs"], gate: { state: "resolved", gateId: NOTE, nodeId: GATE_NODE,
      label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: 2 } });
    let currentDetail = open, refreshed = 0;
    const outcomes: CommandOutcome[] = [], sent: DashboardCommandRequest[] = [];
    let release: (() => void) | undefined;
    const { binding, serve, scope, panel: gatePanel } = bind({
      runDetail: async () => currentDetail,
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope); await new Promise<void>(resolve => { release = resolve; });
        return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
      feedback: outcome => { outcomes.push(outcome); },
      refresh: () => { refreshed++; },
    });
    const panel = (next: LogSelection, currentBinding = binding) => gatePanel(next, currentBinding, transition === "keyed-run-roundtrip" ? next.row.runId : undefined);
    await serve();
    const root = await mount(panel(selected));
    const approve = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === gate.decision!.options[0].label);
    const first = approve(); assert.ok(first); await act(async () => first.click()); assert.equal(sent.length, 1);
    assert.match(document.body.textContent ?? "", /Pending/);
    const commandRevisionChanged = transition === "command-revision";
    const roundTrip = transition === "run-roundtrip" || transition === "keyed-run-roundtrip";
    const authorityReplaced = transition === "foreign-scope" || transition === "unmounted";
    const next = { ...selected, row: { ...selected.row, ...(commandRevisionChanged ? { rowRevision: RowRevisionSchema.parse(4) } : {}) } };
    if (commandRevisionChanged) currentDetail = resolved;
    if (roundTrip) {
      await serve(OTHER);
      await act(async () => root.render(panel(selection(OTHER))));
      assert.doesNotMatch(document.body.textContent ?? "", /Pending/);
    }
    await serve();
    const replacementBinding = transition === "foreign-scope" ? { ...binding, scope: { ...scope, actorId: "other-operator", authority: {} } } : binding;
    await act(async () => root.render(transition === "unmounted" ? null : panel(next, replacementBinding)));
    function checkPendingFeedback() {
      if (authorityReplaced) assert.doesNotMatch(document.body.textContent ?? "", /Pending/);
      else assert.match(document.body.textContent ?? "", /Pending/);
    }
    checkPendingFeedback();
    assert.equal(sent.length, 1);
    if (transition === "identical") { const control = approve(); assert.ok(control); assert.equal(control.disabled, true); await act(async () => control.click()); assert.equal(sent.length, 1); }
    currentDetail = transition === "unmounted" ? open : resolved; assert.ok(release); await act(async () => release?.());
    function checkSettlement() {
      if (roundTrip || authorityReplaced) {
        assert.equal(outcomes.length, 0); assert.equal(refreshed, 0);
        assert.doesNotMatch(document.body.textContent ?? "", /Answer sent\./);
      } else {
        assert.equal(outcomes.at(-1)?.kind, "confirmed"); assert.equal(outcomes.length, 1); assert.equal(refreshed, 0);
        assert.match(document.body.textContent ?? "", /Answer sent\./);
        assert.doesNotMatch(document.body.textContent ?? "", /Pending/);
      }
    }
    checkSettlement();
    assert.equal(sent.length, 1);
    async function replayAfterRemount() {
      await act(async () => root.render(panel(next)));
      assert.equal(document.querySelector("[data-log-notices]")?.textContent, "Answer not confirmed yet");
      const replay = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === "Send the same answer again");
      assert.ok(replay);
      currentDetail = resolved;
      await act(async () => replay.click());
      assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]);
      await act(async () => release?.());
      assert.equal(outcomes.at(-1)?.kind, "confirmed"); assert.equal(refreshed, 0);
    }
    if (transition === "unmounted") await replayAfterRemount();
  });
  it("keeps a newer run's confirmed feedback and lock when the old command settles late", async () => {
    const { gate: firstGate, selected: firstRun, bind, mount } = prepareGate("ONE_CLICK");
    const selected = [firstRun, gateSelection(OTHER)];
    const otherFixtures = runIdentityFixtures(OTHER);
    const gates = [firstGate, otherFixtures.gateDetail(otherFixtures.ONE_CLICK)];
    const resolved = new Set<string>(), releases = new Map<string, () => void>();
    const sent: DashboardCommandRequest[] = [], outcomes: CommandOutcome[] = []; let refreshed = 0;
    const { serve, panel } = bind({
      runDetail: async runId => {
        const index = runId === RUN ? 0 : 1, gate = gates[index];
        const open = openIdentityGate(selected[index], gate.label);
        return resolved.has(runId) ? RunDetailWireSchema.parse({ ...open, rowRevision: 4,
          gate: { state: "resolved", gateId: NOTE, nodeId: GATE_NODE, label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: 2 },
        }) : open;
      },
      gateForRun: runId => gates[runId === RUN ? 0 : 1],
      logsForRun: page,
      executeCommand: async raw => {
        const envelope = DashboardCommandRequestSchema.parse(raw); assert.equal(envelope.family, "gate");
        if (envelope.family !== "gate") throw new Error("gate required");
        sent.push(envelope); await new Promise<void>(resolve => releases.set(envelope.target.runId, resolve));
        return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: envelope.target.runId, gateId: envelope.target.gateId }] });
      },
      feedback: outcome => { outcomes.push(outcome); },
      refresh: () => { refreshed++; },
    });
    const approve = () => { const control = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === gates[0].decision!.options[0].label); assert.ok(control); return control; };
    await serve();
    const root = await mount(panel(selected[0])); await act(async () => approve().click());
    await serve(OTHER);
    await act(async () => root.render(panel(selected[1]))); await act(async () => approve().click()); assert.equal(sent.length, 2);
    resolved.add(OTHER); await act(async () => releases.get(OTHER)?.());
    assert.match(document.body.textContent ?? "", /Answer sent\./);
    assert.equal(approve().disabled, true);
    resolved.add(RUN); await act(async () => releases.get(RUN)?.());
    assert.match(document.body.textContent ?? "", /Answer sent\./);
    assert.equal(approve().disabled, true);
    assert.equal(outcomes.length, 1); assert.equal(outcomes[0].commandId, sent[1].commandId); assert.equal(refreshed, 0); assert.equal(sent.length, 2);
  });
  it("retains uncertain feedback and the exact replay envelope through identical row replacement", async () => {
    const { gate, selected, open, bind, mount } = prepareGate("ONE_CLICK");
    let matched = false, refreshed = 0; const sent: DashboardCommandRequest[] = [];
    const { serve, panel } = bind({
      runDetail: async () => matched ? RunDetailWireSchema.parse({ ...open, rowRevision: 4, gate: { state: "resolved", gateId: NOTE, nodeId: GATE_NODE,
      label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: 2 } }) : open,
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope); return CommandResultSchema.parse({ state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
      refresh: () => { refreshed++; },
    });
    await serve();
    const root = await mount(panel(selected));
    const approve = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === gate.decision!.options[0].label);
    const first = approve(); assert.ok(first); await act(async () => first.click()); assert.equal(sent.length, 1);
    await act(async () => root.render(panel({ ...selected, row: { ...selected.row } })));
    assert.equal(document.querySelector("[data-log-notices]")?.textContent, "Answer not confirmed yet");
    const blocked = approve();
    assert.ok(blocked);
    assert.equal(blocked.disabled, true);
    assert.equal(sent.length, 1); assert.equal(refreshed, 0);
    const replay = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === "Send the same answer again");
    assert.ok(replay);
    matched = true; await act(async () => replay.click()); assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]); assert.equal(refreshed, 0);
  });
  for (const outcome of ["uncertain", "refused"] as const) it(`stabilizes restored ${outcome} command and replay inputs until state or scope changes`, async () => {
    const { gate, selected, bind, mount } = prepareGate("ONE_CLICK");
    let release: (() => void) | undefined; const sent: DashboardCommandRequest[] = [];
    const { client, binding, serve, scope } = bind({
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope);
        if (sent.length > 1) await new Promise<void>(resolve => { release = resolve; });
        return CommandResultSchema.parse(outcome === "refused" || sent.length > 1 ? { state: "rejected", commandId: envelope.commandId, code: "policy-refused", message: "Refused" }
          : { state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
    });
    let current: ReturnType<typeof useRunWiring> | undefined;
    function Probe({ activeBinding }: { activeBinding: DashboardCommandBinding }) { current = useRunWiring(client, selected, activeBinding); return createElement("span", null, current.command?.feedback); }
    await serve();
    const root = await mount(createElement(Probe, { key: "first", activeBinding: binding }));
    await act(async () => current?.onDecision?.(gate.gateRef, gate.decision!.options[0], {})); assert.equal(sent.length, 1);
    await act(async () => root.render(createElement(Probe, { key: "restored", activeBinding: binding })));
    const restored = current?.command, replay = current?.replay; assert.ok(restored); assert.equal(restored.state, outcome);
    for (let tick = 0; tick < 2; tick++) await act(async () => root.render(createElement(Probe, { key: "restored", activeBinding: binding })));
    assert.equal(current?.command, restored); assert.equal(current?.replay, replay); assert.equal(sent.length, 1);
    async function checkRestoredReplay() {
      if (outcome === "uncertain") {
        assert.ok(replay); await act(async () => replay()); assert.equal(current?.command?.state, "pending"); assert.notEqual(current?.command, restored); assert.equal(current?.replay, undefined);
        assert.deepEqual(sent[1], sent[0]); await act(async () => release?.()); assert.equal(current?.command?.state, "refused"); assert.match(document.body.textContent ?? "", /That was refused/);
      } else assert.equal(replay, undefined);
    }
    await checkRestoredReplay();
    const replacement = { ...binding, scope: { ...scope, actorId: "other-operator" } };
    await act(async () => root.render(createElement(Probe, { key: "restored", activeBinding: replacement })));
    assert.equal(current?.command, undefined); assert.equal(current?.replay, undefined);
  });
  for (const authority of ["current", "new-revision", "new-gate", "foreign-actor", "foreign-authority"] as const) it(`projects keyed pending-to-refused recovery only for ${authority} gate authority`, async () => {
    const { fixtures, gate, selected, open, bind, mount } = prepareGate("CHOOSE");
    let currentGate = gate, currentDetail = open, release: (() => void) | undefined;
    const sent: DashboardCommandRequest[] = [], outcomes: CommandOutcome[] = []; let refreshed = 0;
    const { binding, serve, scope, panel: gatePanel } = bind({
      runDetail: async runId => runId === RUN ? currentDetail : detail(selection(runId)),
      gateForRun: () => currentGate,
      logsForRun: page,
      executeCommand: async raw => { const envelope = DashboardCommandRequestSchema.parse(raw); sent.push(envelope); await new Promise<void>(resolve => { release = resolve; });
        return CommandResultSchema.parse(sent.length === 1 ? { state: "rejected", commandId: envelope.commandId, code: "policy-refused", message: "Current decision refused" }
          : { state: "applied", commandId: envelope.commandId, affectedTargets: [{ family: "gate", runId: RUN, gateId: GATE_NODE }] }); },
      feedback: outcome => { outcomes.push(outcome); },
      refresh: () => { refreshed++; },
    });
    const panel = (next: LogSelection, currentBinding = binding) => gatePanel(next, currentBinding, next.row.runId);
    const approve = () => { const control = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === gate.decision!.options[0].label); assert.ok(control); return control; };
    async function choose(index: number) {
      const radio = document.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]; assert.ok(radio); await act(async () => radio.click());
      assert.equal(approve().disabled, false); await act(async () => approve().click());
    }
    await serve(RUN);
    const root = await mount(panel(selected)); await choose(0); assert.equal(sent.length, 1);
    await serve(OTHER); await act(async () => root.render(panel(selection(OTHER))));
    await serve(RUN); await act(async () => root.render(panel(selected)));
    assert.match(document.body.textContent ?? "", /Pending/); assert.equal(approve().disabled, true);
    await act(async () => release?.()); assert.equal(outcomes.length, 0); assert.equal(refreshed, 0);
    const next = { ...selected, row: { ...selected.row, ...(authority === "new-revision" ? { rowRevision: RowRevisionSchema.parse(4) } : {}) } };
    function replaceGateAuthority() {
      if (authority === "new-revision") {
        currentGate = fixtures.gateDetail(fixtures.CHOOSE, { expectedVersion: 4, actions: gate.actions.map(action => ({ ...action, expectedVersion: 4 })) });
        currentDetail = { ...open, rowRevision: RowRevisionSchema.parse(4) };
      }
      if (authority === "new-gate") {
        const section = RunDetailSectionResponseSchema.parse({ section: "identity-gate", payload: { state: "available", value: { ...gate, gateRef: "00000000-0000-4000-8000-0000000000a3" } } });
        assert.equal(section.section, "identity-gate"); if (section.section !== "identity-gate" || section.payload.state !== "available") throw new Error("gate required");
        currentGate = section.payload.value;
        currentDetail = RunDetailWireSchema.parse({ ...open, gate: { ...open.gate, nodeId: "second-gate", revision: 2 } });
      }
    }
    replaceGateAuthority();
    await serve(RUN);
    const nextBinding = authority === "foreign-actor" || authority === "foreign-authority" ? { ...binding, scope: { ...scope,
      ...(authority === "foreign-actor" ? { actorId: "other-operator" } : { authority: {} }) } } : binding;
    await act(async () => root.render(panel(next, nextBinding)));
    assert.equal(sent.length, 1); assert.equal(outcomes.length, 0); assert.equal(refreshed, 0);
    assert.doesNotMatch(document.body.textContent ?? "", /Pending/);
    if (authority !== "current") { assert.doesNotMatch(document.body.textContent ?? "", /That was refused/); return; }
    assert.match(document.body.textContent ?? "", /That was refused/);
    await act(async () => document.querySelectorAll<HTMLButtonElement>('[role="radio"]')[0]?.click()); assert.equal(approve().disabled, false);
    await act(async () => root.render(panel(next, binding))); assert.equal(sent.length, 1);
    await choose(1); assert.equal(sent.length, 2); assert.notEqual(sent[1].commandId, sent[0].commandId);
    function checkCorrectedEnvelopes() {
      for (const [index, envelope] of sent.entries()) { assert.equal(envelope.family, "gate"); if (envelope.family === "gate") assert.deepEqual(envelope.payload,
        { decision: "approved", gateRef: gate.gateRef, optionRef: gate.options[index].ref }); }
    }
    checkCorrectedEnvelopes();
    assert.match(document.body.textContent ?? "", /Pending/); assert.doesNotMatch(document.body.textContent ?? "", /That was refused/); assert.equal(approve().disabled, true);
    await serve(OTHER); await act(async () => root.render(panel(selection(OTHER)))); await serve(RUN); await act(async () => root.render(panel(next)));
    assert.match(document.body.textContent ?? "", /Pending/); assert.doesNotMatch(document.body.textContent ?? "", /That was refused/);
    currentDetail = RunDetailWireSchema.parse({ ...open, rowRevision: 4, gate: { state: "resolved", gateId: NOTE, nodeId: GATE_NODE, label: gate.label, resolution: "approved", resolvedBy: "local-operator", resolvedAt: AT, revision: 2 } });
    await act(async () => release?.()); assert.equal(outcomes.length, 0); assert.equal(refreshed, 0);
    await act(async () => root.render(panel(next, binding)));
    assert.doesNotMatch(document.body.textContent ?? "", /That was refused|Pending/); assert.equal(sent.length, 2);
  });
});
