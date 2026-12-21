// @vitest-environment jsdom
import { DashboardDayWireSchema, QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { queueParentFixture } from "../../support/helpers/dashboard/queue-parent-fixture.js";
import assert from "node:assert/strict";
import { act } from "react";
import { it } from "vitest";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { RunWorkbookReferenceChoiceWireSchema, NativeRunEventWireSchema, RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { RowRevisionSchema } from "../../../src/models/dashboard/primitives.js";
import { DashboardCommandRequestSchema, CommandResultSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import { ActorIdSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { workbookReferenceChoice, workbookReferenceDetail } from "../../support/fixtures/workbook-reference-choice.js";
import { workbookReferenceChoiceId } from "../../../src/dashboard/surfaces/run-detail/logs/workbook-write-model.js";
import { authorityHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";
import { RUN, AT, NOTE, selectionAt, detailAt, logs } from "../../support/fixtures/dashboard/run-wiring-authority-fixtures.js";
import { selectiveOcrRetryFixture } from "../../support/fixtures/dashboard/standalone-ocr-roster.js";

const harness = authorityHarness(RUN, AT);
const ocr = selectiveOcrRetryFixture("current");
const ocrHarness = authorityHarness(ocr.row.runId, ocr.row.updatedAt, ocr.profile.bootstrap);
const ocrSelection = { row: ocr.row, workflowLabel: "Standalone OCR" };

function logsButton(label: string) {
  return [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === label);
}

type OcrRetryProof = "unavailable" | "mismatch" | "exact";

function ocrRetryClient(evidence: "current" | "wrong retryOf" | "same attempt" | "parented" | "stale source" | "lost") {
  const fixture = selectiveOcrRetryFixture(evidence === "stale source" ? "current" : evidence);
  const sent: DashboardCommandRequest[] = [], reads: string[] = [];
  let proof: OcrRetryProof = "unavailable";
  const client: DashboardClient = {
    ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("unexpected OCR retry request"); } }),
    runSection: ocr.retryReads.runSection,
    runDetail: async id => {
      if (sent.length > 0) reads.push(id);
      if (proof === "unavailable" && id === ocr.replacementId) throw new Error("synthetic successor read failure");
      const detail = await (proof === "mismatch" ? fixture : ocr).retryReads.runDetail(id);
      return proof === "mismatch" && evidence === "stale source" && id === ocr.row.runId
        ? RunDetailWireSchema.parse({ ...detail, rowRevision: detail.rowRevision + 1 }) : detail;
    },
    executeCommand: async input => {
      sent.push(DashboardCommandRequestSchema.parse(input));
      return fixture.retryReads.executeCommand(input);
    },
  };
  return { client, sent, reads, prove: (value: OcrRetryProof) => { proof = value; } };
}

it.each(["wrong retryOf", "same attempt", "parented", "stale source"] as const)(
  "checks retained Standalone OCR Retry in Logs across incomplete and exact proof (%s)", async evidence => {
    const { client, sent, reads, prove } = ocrRetryClient(evidence);
    const h = await ocrHarness(client, undefined, true);
    await h.render(ocrSelection);
    const retry = logsButton("Retry step");
    assert.ok(retry && !retry.disabled);
    await act(async () => { retry.click(); retry.click(); });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]?.target, ocr.source);
    assert.equal(h.outcomes.at(-1)?.kind, "uncertain");
    assert.equal(logsButton("Retry step")?.disabled, true);
    assert.equal(logsButton("Replay exact decision"), undefined);
    assert.ok(logsButton("Check outcome"));

    await h.render(ocrSelection, 1);
    const staleCheck = h.state?.checkOutcome;
    assert.ok(staleCheck);
    h.day = { state: "loading" };
    await h.render(ocrSelection, 1);
    assert.equal(logsButton("Check outcome"), undefined);
    reads.length = 0;
    await act(async () => staleCheck());
    assert.deepEqual(reads, []);
    assert.equal(sent.length, 1);
    h.day = { state: "loaded", value: ocr.profile.day };
    await h.render(ocrSelection, 1);

    for (const proof of ["unavailable", "mismatch", "exact"] as const) {
      prove(proof);
      reads.length = 0;
      const check = logsButton("Check outcome");
      assert.ok(check && !check.disabled);
      await act(async () => { check.click(); check.click(); });
      assert.deepEqual(reads, [ocr.row.runId, ocr.replacementId]);
      assert.equal(sent.length, 1);
      assert.equal(h.outcomes.at(-1)?.commandId, sent[0]?.commandId);
      assert.equal(h.outcomes.at(-1)?.kind, proof === "exact" ? "confirmed" : "uncertain");
      assert.equal(logsButton("Retry step")?.disabled, true);
      assert.equal(logsButton("Replay exact decision"), undefined);
    }
    assert.match(document.body.textContent ?? "", /Decision confirmed/u);
    assert.equal(logsButton("Check outcome"), undefined);
  },
);

it("keeps Standalone OCR Retry unresolved when the day becomes stale during Check outcome", async () => {
  const { client, sent, prove } = ocrRetryClient("current");
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let holdSuccessor = false;
  const h = await ocrHarness({ ...client, executeCommand: async input =>
    CommandResultSchema.parse({ ...await client.executeCommand(input), state: "already-applied" }), runDetail: async id => {
    if (holdSuccessor && id === ocr.replacementId) {
      started.resolve();
      await release.promise;
    }
    return client.runDetail(id);
  } }, undefined, true);
  await h.render(ocrSelection);
  const retry = logsButton("Retry step");
  assert.ok(retry && !retry.disabled);
  await act(async () => retry.click());
  const original = h.outcomes.at(-1)?.reply;
  assert.ok(original && "state" in original);
  assert.equal(original.state, "already-applied");
  const check = logsButton("Check outcome");
  assert.ok(check);
  prove("exact");
  holdSuccessor = true;
  await act(async () => { check.click(); await started.promise; });
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.equal(logsButton("Check outcome"), undefined);

  const feedbackCount = h.outcomes.length;
  h.day = { state: "loading" };
  await h.render(ocrSelection);
  await act(async () => release.resolve());
  assert.equal(h.outcomes.length, feedbackCount);
  assert.equal(h.outcomes.at(-1)?.kind, "uncertain");
  assert.ok(h.outcomes.at(-1)?.reply);
  assert.equal(sent.length, 1);

  h.day = { state: "loaded", value: ocr.profile.day };
  await h.render(ocrSelection);
  const currentCheck = logsButton("Check outcome");
  assert.ok(currentCheck);
  await act(async () => currentCheck.click());
  assert.equal(h.outcomes.at(-1)?.kind, "confirmed");
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.equal(sent.length, 1);
});

it("keeps a lost Standalone OCR Retry reply blocked in Logs", async () => {
  const { client, sent, reads } = ocrRetryClient("lost");
  const h = await ocrHarness(client, undefined, true);
  await h.render(ocrSelection);
  const retry = logsButton("Retry step");
  assert.ok(retry && !retry.disabled);
  await act(async () => { retry.click(); retry.click(); });
  assert.equal(h.outcomes.at(-1)?.kind, "uncertain");
  assert.equal(h.outcomes.at(-1)?.reply, undefined);
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.ok(logsButton("Check outcome"));
  assert.equal(logsButton("Replay exact decision"), undefined);
  assert.equal(sent.length, 1);
  assert.deepEqual(reads, []);
});

for (const outcome of ["applied", "lost", "refused", "mismatch"] as const) it(`retains one batch root Retry through ${outcome} without inventing child authority`, async () => {
  const base = selectionAt(3);
  const selected: LogSelection = { ...base, row: QueueSurfaceWireSchema.parse({ ...base.row, workflowId: "person-lookup", parent: null,
    status: "failed", endedAt: { state: "present", value: AT },
    session: { state: "present", itemScope: "session", sessionId: RunIdSchema.parse(NOTE), origin: { kind: "start-plan", startPlanId: RunIdSchema.parse(NOTE), actorId: ActorIdSchema.parse("local-operator") },
      presentation: { layout: "batch", groupInQueue: true, version: RowRevisionSchema.parse(1), startedAt: AT } },
    actions: [{ key: "retry-batch-member", kind: "command", command: "retry", label: "Retry", icon: "retry", intent: "neutral", expectedVersion: 3, placement: ["banner"] }] }) };
  const source = detailAt(selected, 3);
  const replacementId = RunIdSchema.parse("00000000-0000-4000-8000-000000000004");
  const next = RunDetailWireSchema.parse({ ...source, runId: replacementId, rowRevision: 1,
    header: { ...source.header, runId: replacementId, retryOf: RUN, status: "queued", attempt: source.header.attempt + 1 } });
  const sent: DashboardCommandRequest[] = [];
  let release: (() => void) | undefined;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const client: DashboardClient = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("unexpected root retry read"); } }),
    runDetail: async id => id === replacementId ? next : source, runSection: async () => logs(),
    dashboardDay: async () => DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: [selected.row, { ...selected.row, runId: replacementId, attempt: next.header.attempt,
      itemId: outcome === "mismatch" ? replacementId : selected.row.itemId, rowRevision: RowRevisionSchema.parse(1), status: "queued", endedAt: { state: "absent", reason: "queued" }, actions: [] }] }),
    executeCommand: async raw => { const request = DashboardCommandRequestSchema.parse(raw); sent.push(request); await waiting;
      if (outcome === "lost") throw new Error("synthetic lost retry reply");
      return CommandResultSchema.parse(outcome === "refused" ? { state: "rejected", code: "policy-refused", message: "refused", commandId: request.commandId }
        : { state: "applied", commandId: request.commandId, affectedTargets: [{ family: "run", runId: RUN }, { family: "run", runId: replacementId }] }); },
  };
  const h = await harness(client); await h.render(selected);
  assert.equal(h.state?.onChildRetry, undefined); assert.ok(h.state?.onBatchMemberRetry);
  const retainedRetry = h.state.onBatchMemberRetry;
  h.day = { state: "loading" }; await h.render(selected);
  assert.equal(h.state?.onBatchMemberRetry, undefined);
  await act(async () => retainedRetry()); assert.equal(sent.length, 0);
  h.day = { state: "loaded", value: FIXTURE_DAY_WIRE }; await h.render(selected);
  const retry = retainedRetry;
  await act(async () => { retry(); retry(); });
  assert.equal(sent.length, 1); assert.equal(h.state?.command?.state, "pending"); assert.equal(h.state?.onBatchMemberRetry, undefined);
  assert.deepEqual(sent[0].target, { runId: RUN, expectedVersion: 3 });
  await act(async () => release?.());
  assert.equal(h.state?.command?.state, outcome === "applied" ? "settled" : outcome === "refused" ? "refused" : "uncertain", JSON.stringify(h.outcomes));
  assert.equal(h.refreshed, 0);
  if (outcome === "lost") {
    assert.ok(h.state?.replay); await act(async () => h.state?.replay?.());
    assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]);
    await h.render({ ...selected, row: { ...selected.row, actions: [] } });
    await act(async () => h.state?.replay?.()); assert.equal(sent.length, 3); assert.deepEqual(sent[2], sent[0]);
    await h.render({ ...selected, row: { ...selected.row, rowRevision: RowRevisionSchema.parse(4), actions: [] } });
    await act(async () => h.state?.replay?.()); assert.equal(sent.length, 3);
  }
});

for (const outcome of ["lost", "refused"] as const) it(`disables mounted EC Retry through stale, pending and ${outcome} authority, including retained callbacks`, async () => {
  const base = selectionAt(3);
  const selected: LogSelection = { ...base, row: QueueSurfaceWireSchema.parse({ ...base.row, workflowId: "emergency-contact-member", status: "failed",
    endedAt: { state: "present", value: AT }, parent: queueParentFixture(NOTE, { visibility: "inline" }), actions: [] }) };
  const source = detailAt(selected, 3, { header: { ...detailAt(selected, 3).header, parentRunId: NOTE }, childRetry: {
    key: "retry-child", label: "Retry", kind: "command", command: "retry", expectedVersion: 3, intent: "neutral", icon: "retry", placement: ["banner"] } });
  const sent: DashboardCommandRequest[] = [];
  let release: (() => void) | undefined;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const client: DashboardClient = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("unexpected EC retry read"); } }),
    runDetail: async () => source, runSection: async () => logs(), executeCommand: async raw => {
      const request = DashboardCommandRequestSchema.parse(raw); sent.push(request); await waiting;
      if (outcome === "lost") throw new Error("synthetic EC retry lost reply");
      return CommandResultSchema.parse({ state: "rejected", commandId: request.commandId, code: "RUN_CONTINUATION_REFUSED", message: "Synthetic refusal" });
    } };
  const h = await harness(client, undefined, true); await h.render(selected);
  const retry = document.querySelector<HTMLButtonElement>('[aria-label="Run actions"] button[aria-label="Retry"]'); assert.ok(retry && !retry.disabled);
  const retainedRetry = h.state?.onChildRetry; assert.ok(retainedRetry);
  h.day = { state: "loading" }; await h.render(selected);
  assert.equal(retry.disabled, true); assert.equal(h.state?.onChildRetry, undefined);
  await act(async () => retainedRetry()); assert.equal(sent.length, 0);
  h.day = { state: "loaded", value: FIXTURE_DAY_WIRE }; await h.render(selected);
  assert.equal(retry.disabled, false);
  await act(async () => { retry.click(); retry.click(); });
  assert.equal(sent.length, 1); assert.equal(retry.disabled, true);
  await act(async () => release?.());
  assert.equal(retry.disabled, outcome === "lost");
  const retainedReplay = h.state?.replay;
  h.day = { state: "loading" }; await h.render(selected);
  assert.equal(retry.disabled, true); assert.equal(h.state?.onChildRetry, undefined); assert.equal(h.state?.replay, undefined);
  await act(async () => { retainedRetry(); retainedReplay?.(); }); assert.equal(sent.length, 1);
});

it("dispatches the served child retry once and checks its replacement before refreshing", async () => {
  const selected = selectionAt(3), sent: DashboardCommandRequest[] = [];
  const replacementId = "00000000-0000-4000-8000-000000000004";
  const source = detailAt(selected, 3, { header: { ...detailAt(selected, 3).header, parentRunId: NOTE, status: "failed" },
    childRetry: { key: "retry-child", kind: "command", command: "retry", label: "Retry", expectedVersion: 3,
      icon: "retry", intent: "neutral", placement: ["banner"] } });
  const next = RunDetailWireSchema.parse({ ...source, runId: replacementId, rowRevision: 1, childRetry: undefined,
    header: { ...source.header, runId: replacementId, retryOf: RUN, attempt: source.header.attempt + 1, status: "queued" } });
  let release: (() => void) | undefined;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const client: DashboardClient = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("unexpected retry fixture read"); } }),
    runDetail: async (id: string) => id === replacementId ? next : source,
    runSection: async () => logs(),
    executeCommand: async (raw: unknown) => {
      const request = DashboardCommandRequestSchema.parse(raw); sent.push(request); await waiting;
      return CommandResultSchema.parse({ state: "applied", commandId: request.commandId,
        affectedTargets: [{ family: "run", runId: RUN }, { family: "run", runId: replacementId }] });
    },
  };
  const h = await harness(client); await h.render(selected);
  assert.ok(h.state?.onChildRetry);
  const retry = h.state.onChildRetry;
  await act(async () => { retry(); retry(); });
  assert.equal(sent.length, 1); assert.equal(h.state?.command?.state, "pending");
  assert.equal(h.state?.onChildRetry, undefined);
  assert.equal(sent[0].type, "retry"); assert.deepEqual(sent[0].target, { runId: RUN, expectedVersion: 3 });
  await act(async () => release?.());
  assert.equal(h.state?.command?.state, "settled"); assert.equal(h.refreshed, 0);
  assert.equal(h.state?.onChildRetry, undefined);
});

it.each(["same-child", "changed-revision", "root-run"] as const)("reconciles a lost child-retry reply only for the retained source (%s)", async sourceState => {
  const selected = selectionAt(3), sent: DashboardCommandRequest[] = [];
  const replacementId = "00000000-0000-4000-8000-000000000004";
  const source = detailAt(selected, 3, { header: { ...detailAt(selected, 3).header, parentRunId: NOTE, status: "failed" },
    childRetry: { key: "retry-child", kind: "command", command: "retry", label: "Retry", expectedVersion: 3,
      icon: "retry", intent: "neutral", placement: ["banner"] } });
  const next = RunDetailWireSchema.parse({ ...source, runId: replacementId, rowRevision: 1, childRetry: undefined,
    header: { ...source.header, runId: replacementId, retryOf: RUN, attempt: source.header.attempt + 1, status: "queued" } });
  let accepted = false;
  const client: DashboardClient = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => { throw new Error("unexpected retry fixture read"); } }),
    runDetail: async (id: string) => id === replacementId ? next : !accepted ? source : RunDetailWireSchema.parse({ ...source, childRetry: undefined,
      rowRevision: sourceState === "changed-revision" ? 4 : 3,
      header: { ...source.header, parentRunId: sourceState === "root-run" ? undefined : NOTE } }),
    runSection: async () => logs(),
    executeCommand: async (raw: unknown) => {
      const request = DashboardCommandRequestSchema.parse(raw); sent.push(request);
      if (!accepted) { accepted = true; throw new Error("accepted retry reply lost"); }
      return CommandResultSchema.parse({ state: "already-applied", commandId: request.commandId,
        affectedTargets: [{ family: "run", runId: RUN }, { family: "run", runId: replacementId }] });
    },
  };
  const h = await harness(client); await h.render(selected);
  assert.ok(h.state?.onChildRetry);
  await act(async () => h.state?.onChildRetry?.());
  assert.equal(sent.length, 1); assert.equal(h.state?.command?.state, "uncertain");
  await h.serve(); await h.render(sourceState === "changed-revision" ? selectionAt(4) : selected, 1);
  assert.equal(h.state?.snapshot?.detail.childRetry, undefined);
  assert.equal(h.state?.onChildRetry, undefined); assert.ok(h.state?.replay);
  await act(async () => h.state?.replay?.());
  if (sourceState === "same-child") {
    assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]);
    assert.equal(h.outcomes.at(-1)?.kind, "confirmed"); assert.equal(h.state?.command, undefined); assert.equal(h.refreshed, 0);
  } else {
    assert.equal(sent.length, 1); assert.equal(h.state?.command?.state, "uncertain"); assert.equal(h.refreshed, 0);
  }
});

it("continues a reference choice inline and retains its exact uncertain command across remount", async () => {
  const selected = selectionAt(3), f = workbookReferenceChoice(3, RUN, selected.row.traceId), sent: DashboardCommandRequest[] = [];
  let replay = false, resolved = false;
  const choice = () => RunWorkbookReferenceChoiceWireSchema.parse({ ...f.choice, native: NativeRunEventWireSchema.parse({ ...f.choice.native, order: resolved ? 11 : 10,
    eventId: resolved ? '10000000-0000-4000-8000-000000000011' : f.choice.native.eventId }),
    ...(resolved ? { resolution: { state: 'resolved' as const, workbookVersion: f.target.workbookVersion, resolvedAt: AT, selected: f.candidates[1] } } : {}) });
  const section = () => RunDetailSectionResponseSchema.parse({ section: 'workbook-writes', payload: { runId: RUN, operations: [], referenceChoices: [choice()] } });
  const client = { artifactUrl: (id: string) => `/artifacts/${id}`,
    runDetail: async () => detailAt(selected, resolved ? 4 : 3, { availableSections: ['logs', 'workbook-writes'],
      timeline: { steps: [...detailAt(selected, 3).timeline.steps!, ...workbookReferenceDetail(choice()).timeline.steps!],
        events: workbookReferenceDetail(choice()).timeline.events.map(event => ({ ...event, at: AT })) },
      gate: { state: resolved ? 'resolved' : 'open', gateId: NOTE, nodeId: f.target.gateId, label: 'Choose roster row',
        ...(resolved ? { resolution: 'approved', resolvedBy: 'local-operator', resolvedAt: AT, revision: 2 } : { openedAt: AT, revision: 1 }) } }),
    runSection: async (_run: string, name: string) => name === 'logs' ? logs() : section(),
    executeCommand: async (raw: unknown) => {
      const request = DashboardCommandRequestSchema.parse(raw); sent.push(request);
      if (!replay) throw new Error('reply lost');
      resolved = true;
      return CommandResultSchema.parse({ state: 'already-applied', commandId: request.commandId,
        affectedTargets: [{ family: 'gate', runId: RUN, gateId: f.target.gateId }, { family: 'run', runId: RUN }] });
    },
  } as unknown as DashboardClient;
  let confirmations = 0;
  const h = await harness(client, () => { confirmations++; }); await h.render(selected);
  const id = workbookReferenceChoiceId(f.choice), action = servedReferenceOption(f);
  await act(async () => h.state?.onDecision?.(id, action, { candidate: 'foreign' })); assert.equal(sent.length, 0);
  await act(async () => h.state?.onDecision?.(id, action, { candidate: `${f.candidates[1].sheetId}/${f.candidates[1].rowId}` }));
  assert.equal(confirmations, 0); assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'resolve-workbook-reference-row');
  assert.deepEqual(sent[0].payload, { sheetId: f.candidates[1].sheetId, rowId: f.candidates[1].rowId });
  assert.equal(h.state?.command?.state, 'uncertain'); assert.equal(h.state?.onDecision, undefined);
  await h.render(selected, 1); assert.equal(h.state?.command?.state, 'uncertain'); assert.ok(h.state?.replay);
  replay = true; await act(async () => h.state?.replay?.());
  assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]);
  assert.equal(h.state?.command?.state, 'settled'); assert.equal(h.refreshed, 0);
});

function servedReferenceOption(f: ReturnType<typeof workbookReferenceChoice>) {
  assert.ok(f.choice.resolution.state === "available" && f.choice.resolution.decision?.options[0]); return f.choice.resolution.decision.options[0];
}


it("refuses Retry and retained outcome checks when the source catalog is missing", async () => {
  const { client, sent, reads, prove } = ocrRetryClient("current");
  const h = await ocrHarness(client, undefined, true);
  h.catalog = [];
  await h.render(ocrSelection);
  const unavailable = logsButton("Retry step");
  assert.ok(unavailable?.disabled);
  await act(async () => unavailable.click());
  assert.equal(sent.length, 0);
  h.catalog = undefined;
  await h.render(ocrSelection);
  const retry = logsButton("Retry step");
  assert.ok(retry && !retry.disabled);
  await act(async () => retry.click());
  assert.equal(sent.length, 1);
  assert.equal(h.outcomes.at(-1)?.kind, "uncertain");
  await h.render(ocrSelection);
  const checkOutcome = () => h.state?.checkOutcome;
  const check = checkOutcome();
  assert.ok(check);
  h.catalog = [];
  await h.render(ocrSelection);
  assert.equal(checkOutcome(), undefined);
  assert.equal(logsButton("Check outcome"), undefined);
  assert.equal(logsButton("Retry step")?.disabled, true);
  assert.equal(logsButton("Replay exact decision"), undefined);
  const previousReads = [...reads];
  prove("exact");
  await act(async () => check());
  assert.deepEqual(reads, previousReads);
  h.catalog = undefined;
  await h.render(ocrSelection);
  const restored = checkOutcome();
  assert.ok(restored);
  await act(async () => restored());
  assert.equal(h.outcomes.at(-1)?.kind, "confirmed");
  assert.equal(sent.length, 1);
});
