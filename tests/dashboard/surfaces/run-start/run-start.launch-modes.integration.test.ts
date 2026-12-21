// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { launchModes } from "../../../../src/backend/runs/start/launch-modes.js";
import { projectStartRows, projectStartSteps, startRowWire } from "../../../../src/backend/runs/start/step-selection.js";
import { previewWorkbookRows } from "../../../../src/dashboard/surfaces/run-start/run-workbook-rows-model.js";
import { effectiveLaunchModes } from "../../../../src/dashboard/surfaces/run-start/run-start-request-model.js";
import { freshLaunchDraft } from "../../../../src/dashboard/surfaces/run-start/run-launch-draft-model.js";
import { dismissLaunchRecovery, readLaunchRecovery, readLaunchVerificationPlan, retainLaunchFinal } from "../../../../src/dashboard/surfaces/run-start/run-launch-recovery.js";
import { CommandResultSchema, StartCommandRequestSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import type { JsonValue } from "../../../../src/rules/validation/canonical-json.js";
import { CommandBindingContext, DashboardAccessContext, useDashboardCommandBinding } from "../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { RunStartDialog, type RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { RunHistoryTargetSchema, type RunHistoryTarget } from "../../../../src/models/dashboard/run-history.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { runDialogReferenceReads } from "../../../support/fixtures/dashboard/run-dialog-reference-fixtures.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { dialogControls } from "../../../support/helpers/dashboard/run-start-dialog-controls.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { typed, snapshot, settleAll, planFor } from "./run-start.dialog-plan.js";

const h = createRunStartDialogHarness();
let remountRoot: Root | undefined;
afterEach(async () => {
  try {
    await act(async () => remountRoot?.unmount());
  } finally {
    remountRoot = undefined;
    await h.cleanup();
  }
});

const previewOnly = { ...typed, launchModes: { state: "preview-only" as const, supportsDryRun: true as const,
  reason: "Saved transaction cannot be verified.", stopPoint: "Dry run stops before Save." } };
const live = { ...typed, launchModes: { state: "live" as const, supportsDryRun: true } };

const unverified = { ...typed, launchModes: { state: "unverified" as const, supportsDryRun: true,
  reason: "Transaction support is unverified." } };

function assertExternalPreflight() {
  const checks = document.querySelector('section[aria-label="Checks"]');
  assert.match(checks?.querySelector('[role="status"]')?.textContent ?? "", /External preflight passed/u);
  assert.doesNotMatch(checks?.textContent ?? "", /Ready to start|All checks passed/u);
}

function blockedReview(text: string, reason: RegExp) {
  const footer = document.querySelector('[role="dialog"] [data-slot="dialog-footer"]');
  assert.match(footer?.querySelector('[role="status"]')?.textContent ?? "", reason);
  assertExternalPreflight();
  assert.doesNotMatch(text, /Ready to start|All checks passed/u);
}

it.each(["installed", "sample", "unavailable"] as const)("requires an explicit preview choice in %s", async access => {
  const planned = vi.fn(async (request: unknown) => planFor(request));
  const executed = vi.fn(async () => h.APPLIED);
  const dialog = await h.openDialog(h.stubClient({ submitStartPlan: planned, executeCommand: executed }),
    { workflows: [previewOnly], panelWorkflowId: typed.workflowId }, undefined,
    child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.text().match(/Dry run stops before Save/gu)?.length, 1);
  blockedReview(dialog.text(), /Saved transaction cannot be verified\. Turn on Dry run/u);
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Start live run"), false);
  assert.equal(dialog.disabled("Start dry run"), true);
  await dialog.press("Start dry run");
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.equal(planned.mock.calls.length, 0);
  const toggle = [...document.querySelectorAll<HTMLElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Dry run"));
  assert.ok(toggle);
  await act(async () => toggle.focus());
  await dialog.enter({ on: toggle });
  assert.equal(planned.mock.calls.length, 0);
  await act(async () => toggle.click());
  assert.equal(document.activeElement === toggle, true);
  assert.equal(dialog.disabled("Start dry run"), access !== "installed");
  if (access !== "installed") {
    const reason = access === "sample" ? /Sample dashboard is read-only/u : /Dashboard environment is unavailable/u;
    blockedReview(dialog.text(), reason);
    assert.equal(await dialog.enter({ on: document.body }), false);
  }
  await dialog.press("Start dry run");
  await settleAll();
  assert.equal(planned.mock.calls.length, access === "installed" ? 1 : 0);
  if (access === "installed") assert.equal(StartPlanRequestSchema.parse(planned.mock.calls[0][0]).dryRun, true);
  else assert.equal(executed.mock.calls.length, 0);
});

it("blocks a stale live choice and unknown support after the catalog changes", async () => {
  const planned = vi.fn(async (request: unknown) => planFor(request));
  const executed = vi.fn(async () => h.APPLIED);
  const dialog = await h.openDialog(h.stubClient({ submitStartPlan: planned, executeCommand: executed }),
    { workflows: [live], panelWorkflowId: typed.workflowId });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.disabled("Start live run"), false);
  for (const flow of [previewOnly, { ...live, launchModes: undefined }, unverified]) {
    await dialog.rerender({ catalog: buildWorkflowCatalog([flow], { [flow.workflowId]: "served" }) });
    const next = flow === previewOnly ? /Turn on Dry run/u : /Choose a workflow with verified launch support/u;
    blockedReview(dialog.text(), next);
    assert.equal(h.buttons().some(button => h.buttonName(button) === "Start live run"), false);
    if (flow !== previewOnly) assert.equal(dialog.disabled("Start run"), true);
    assert.equal(await dialog.enter({ on: document.body }), false);
    assert.equal(h.buttons().some(button => /^Start .*run$/u.test(h.buttonName(button)) && !button.disabled && button.getAttribute("data-disabled") === null), false);
  }
  assert.deepEqual([planned.mock.calls, executed.mock.calls], [[], []]);
});

it.each([
  { support: "preview only", flow: previewOnly, label: "Start dry run", reason: /Turn on Dry run/u },
  { support: "unverified", flow: unverified, label: "Start run", reason: /Transaction support is unverified.*Use Start run/u },
  { support: "missing", flow: { ...live, launchModes: undefined }, label: "Start run", reason: /Launch support could not be verified.*Use Start run/u },
])("reviews a stored live Rerun with $support support", async ({ flow, label, reason }) => {
  const planned = vi.fn(async (request: unknown) => planFor(request));
  const executed = vi.fn(async () => h.APPLIED);
  const read = vi.fn(async () => ({ state: "available" as const, snapshot: RerunValuesSnapshotSchema.parse({ ...snapshot,
    source: { ...snapshot.source, outcome: "done" } }) }));
  const warnings = vi.fn(async (request: unknown) => {
    const { source, workflowId } = RerunWarningRequestSchema.parse(request);
    return RerunWarningWireSchema.parse({ workflowId, rerun: { source, warnings: [], warningDigest: h.HASH } });
  });
  const dialog = await h.openDialog(h.stubClient({ rerunValues: read, previewRerunWarnings: warnings, submitStartPlan: planned, executeCommand: executed }),
    { workflows: [flow], panelWorkflowId: typed.workflowId, rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick: true });
  await settleAll();
  assert.equal(read.mock.calls.length, 1);
  if (dialog.stage() === "Steps") await dialog.press("Next");
  await settleAll();
  blockedReview(dialog.text(), reason);
  assert.equal(dialog.disabled(label), true);
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Start live run"), false);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual([warnings.mock.calls, planned.mock.calls, executed.mock.calls], [[], [], []]);
  if (flow === previewOnly) {
    assert.equal(dialog.text().match(/Dry run stops before Save/gu)?.length, 1);
    const toggle = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Dry run"));
    assert.ok(toggle);
    assert.equal(toggle.checked, false);
    await act(async () => toggle.click());
    assert.deepEqual([warnings.mock.calls, planned.mock.calls, executed.mock.calls], [[], [], []]);
    assert.equal(dialog.disabled(label), false);
    await dialog.press(label);
    assert.equal(warnings.mock.calls.length, 1);
    assert.equal(planned.mock.calls.length, 1);
    assert.equal(StartPlanRequestSchema.parse(planned.mock.calls[0][0]).dryRun, true);
  }
});

const conditional = { ...previewOnly.launchModes, liveInputMode: "rehire" };
it.each<{ name: string; submissions: JsonValue[]; allowed: boolean }>([
  { name: "rehire", submissions: [{ mode: "rehire" }], allowed: true },
  { name: "new hire", submissions: [{ mode: "new-hire" }], allowed: false },
  { name: "mixed", submissions: [{ mode: "rehire" }, { mode: "new-hire" }], allowed: false },
  { name: "empty", submissions: [], allowed: false },
  { name: "incomplete", submissions: [{}], allowed: false },
  { name: "malformed", submissions: [{ mode: true }], allowed: false },
])("derives conditional live availability for $name", ({ submissions, allowed }) => {
  const facts = { draft: freshLaunchDraft(typed), snapshot: null, pdfSurface: undefined,
    preview: { entries: [], submissions, problem: null } };
  assert.equal(effectiveLaunchModes(conditional, facts).state, allowed ? "live" : "preview-only");
});

it("uses replacement or retained canonical Rerun input and refuses missing source", () => {
  const original = RerunValuesSnapshotSchema.parse({ ...snapshot, sourceInput: { state: "available", value: { mode: "rehire" } } });
  const draft = freshLaunchDraft(typed);
  const facts = { draft, snapshot: original, pdfSurface: undefined,
    preview: { entries: [], submissions: [{ mode: "new-hire" }], problem: null } };
  assert.equal(effectiveLaunchModes(conditional, facts).state, "preview-only");
  const interrupted = { ...facts, draft: { ...draft, interruptedRerun: true as const } };
  assert.equal(effectiveLaunchModes(conditional, interrupted).state, "live");
  assert.equal(effectiveLaunchModes(conditional, { ...interrupted, snapshot: null }).state, "preview-only");
});

it("opens a conditional one-click Rerun for review even when the retained input matches", async () => {
  const planned = vi.fn(async (request: unknown) => planFor(request));
  const executed = vi.fn(async () => h.APPLIED);
  const flow = { ...previewOnly, launchModes: { ...previewOnly.launchModes, liveInputMode: "search" } };
  const read = vi.fn(async () => ({ state: "available" as const, snapshot: RerunValuesSnapshotSchema.parse({ ...snapshot,
    source: { ...snapshot.source, outcome: "done" } }) }));
  const dialog = await h.openDialog(h.stubClient({ rerunValues: read, submitStartPlan: planned, executeCommand: executed }),
    { workflows: [flow], panelWorkflowId: typed.workflowId, rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick: true });
  await settleAll();
  if (dialog.stage() === "Steps") await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.disabled("Start live run"), false);
  assert.deepEqual([planned.mock.calls, executed.mock.calls], [[], []]);
  assert.match(dialog.text(), /Dry run stops before Save/u);
});

it("recomputes conditional Onboarding availability after a saved-row mode edit", () => {
  const surface = DESCRIPTORS.find(entry => entry.id === "onboarding")?.surfaces.inputRun;
  assert.ok(surface);
  const rows = [{ sheetId: "sample", rowId: "sample-row", sourceLabel: "Sample row", key: { state: "available" as const, value: "hire@example.test" } }];
  const facts = { draft: freshLaunchDraft(typed), snapshot: null, pdfSurface: undefined };
  for (const [mode, expected] of [["rehire", "live"], ["new-hire", "preview-only"], ["", "preview-only"]] as const) {
    const preview = previewWorkbookRows(surface, rows, { mode });
    assert.equal(effectiveLaunchModes(conditional, { ...facts, preview }).state, expected);
  }
});

async function pendingRehireStart(profileTarget?: RunHistoryTarget) {
  const descriptor = DESCRIPTORS.find(entry => entry.id === "onboarding");
  assert.ok(descriptor?.surfaces.inputRun && descriptor.workbookReference);
  const { id, label, version, requiredWorkbookFields, workbookReference } = descriptor;
  const workflow = { ...typed, workflowId: id, label, version, launchModes: launchModes(descriptor),
    requiredWorkbookFields: [...requiredWorkbookFields], workbookReference,
    steps: projectStartSteps(descriptor), rows: projectStartRows(descriptor).map(startRowWire),
    inputRun: { state: "present" as const, surface: descriptor.surfaces.inputRun } };
  const workbook = runDialogReferenceReads(["First"], workbookReference.id, {
    workflowId: id, label, keyFieldId: workbookReference.keyFieldId, writableFields: workbookReference.writableFields,
    fields: requiredWorkbookFields, row: ["hire@example.test", "Example Hire", null, null, null],
  });
  const planned = vi.fn(async (request: unknown) => {
    const asked = StartPlanRequestSchema.parse(request);
    const plan = planFor(asked);
    const selectedRow = asked.workbookReferences?.[0]?.selectedRow;
    assert.deepEqual(selectedRow, { sheetId: "first", rowId: "row-1" });
    return StartPlanWireSchema.parse({ ...plan, startPlanId: crypto.randomUUID(), planned: plan.planned.map(entry => ({ ...entry,
      workbookReferences: entry.workbookReferences?.map(reference => ({ ...reference, selectedRow })),
    })) });
  });
  const dispatch = Promise.withResolvers<CommandResult>();
  const retry = Promise.withResolvers<CommandResult>();
  const executed = vi.fn((_request: unknown) => retry.promise).mockImplementationOnce(() => dispatch.promise);
  const receipt = Promise.withResolvers<{ state: "unavailable" }>();
  const checked = vi.fn((_command: unknown, _dryRun: boolean) => receipt.promise);
  const applied = vi.fn();
  const client = Object.assign(h.stubClient({ ...workbook, submitStartPlan: planned, startCommandResult: checked }), { executeCommand: executed });
  const render = retainedDialogMount(client, workflow, applied);
  const closed = vi.fn();
  await render(0, profileTarget, { onOpenChange: closed });
  const dialog = dialogControls(extra => render(0, profileTarget, { onOpenChange: closed, ...extra }));
  await h.chooseReference("Roster");
  await settleAll();
  assert.ok(h.buttons().some(button => h.buttonName(button) === "Roster worksheets, First"));
  assert.deepEqual(closed.mock.calls, []);
  const newHire = document.querySelector<HTMLInputElement>('input[type="radio"][value="new-hire"]');
  const rehire = document.querySelector<HTMLInputElement>('input[type="radio"][value="rehire"]');
  assert.ok(newHire && rehire);
  assert.deepEqual([newHire.checked, rehire.checked], [true, false]);
  assert.equal(newHire.matches(":disabled") || rehire.matches(":disabled"), false);
  await act(async () => rehire.click());
  await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.stage(), "Start");
  assert.equal(dialog.disabled("Start live run"), false);
  assert.match(dialog.text(), /Ready to start/u);
  assert.deepEqual([planned.mock.calls, executed.mock.calls, checked.mock.calls], [[], [], []]);
  await dialog.press("Start live run");
  assert.equal(planned.mock.calls.length, 1);
  const retained = readLaunchRecovery(window.sessionStorage, h.ACTOR_ID);
  assert.ok(retained);
  assert.deepEqual(executed.mock.calls, [[retained]]);
  const verification = readLaunchVerificationPlan(window.sessionStorage, h.ACTOR_ID);
  assert.equal(verification?.dryRun, false);
  assert.deepEqual(verification?.rehire, profileTarget === undefined ? {} : { session: profileTarget });
  assert.deepEqual(checked.mock.calls, []);
  assert.equal(dialog.disabled("Start live run"), true);
  assertExternalPreflight();
  assert.deepEqual(closed.mock.calls, []);
  return { dialog, retained, dispatch, retry, receipt, checked, planned, executed, applied, closed, render };
}

it("reports only external preflight while the original Rehire Start stays locked", async () => {
  const { dialog, retained, dispatch, receipt, checked, planned, executed, applied } = await pendingRehireStart();
  await act(async () => dispatch.reject(new Error("Start reply lost")));
  assert.deepEqual(checked.mock.calls, []);
  assert.equal(dialog.disabled("Start live run"), true);
  assert.equal(dialog.disabled("Check result"), false);
  assertExternalPreflight();
  const surface = document.querySelector('[role="dialog"]');
  assert.ok(surface);
  await dialog.press("Check result");
  assert.equal(checked.mock.calls.length, 1);
  const [checkedCommand, checkedDryRun] = checked.mock.lastCall ?? [];
  assert.deepEqual([checkedCommand, checkedDryRun], [retained, false]);
  assert.equal(dialog.disabled("Check result"), true);
  assert.equal(dialog.disabled("Start live run"), true);
  assert.match(dialog.text(), /Checking the original Rehire start/u);
  assertExternalPreflight();
  assert.ok(surface.contains(document.activeElement));
  await act(async () => receipt.resolve({ state: "unavailable" }));
  assert.equal(dialog.stage(), "Start");
  assert.match(dialog.text(), /Rehire start could not be confirmed and stays locked/u);
  assertExternalPreflight();
  assert.equal(dialog.disabled("Check result"), false);
  assert.equal(dialog.disabled("Start live run"), true);
  assert.equal(dialog.disabled("1 Input"), true);
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Replay exact submission"), false);
  assert.ok(surface.contains(document.activeElement));
  assert.equal(await dialog.enter({ on: surface }), false);
  assert.deepEqual(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), retained);
  assert.deepEqual([planned.mock.calls.length, executed.mock.calls.length, checked.mock.calls.length, applied.mock.calls.length], [1, 1, 1, 0]);
});

it.each(["before reopen", "after reopen"] as const)("releases a closed Rehire Start refused %s", async order => {
  const { dialog, retained, dispatch, retry, checked, planned, executed, applied, closed } = await pendingRehireStart();
  await closePendingRehire(dialog, closed);
  if (order === "after reopen") {
    await dialog.rerender({ open: true });
    assert.match(dialog.text(), /A previous submission needs readback/u);
    assert.equal(dialog.disabled("Next"), true);
  }
  await act(async () => dispatch.resolve(rehireRefusal(retained.commandId)));
  assert.equal(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), null);
  assert.equal(readLaunchVerificationPlan(window.sessionStorage, h.ACTOR_ID), undefined);
  if (order === "before reopen") {
    assert.equal(document.querySelector('[role="dialog"]'), null);
    await dialog.rerender({ open: true });
  }
  assert.equal(dialog.stage(), "Input");
  assert.doesNotMatch(dialog.text(), /A previous submission needs readback/u);
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Check result"), false);
  assert.deepEqual(closed.mock.calls, [[false]]);
  assert.deepEqual([planned.mock.calls.length, executed.mock.calls.length, checked.mock.calls.length, applied.mock.calls.length], [1, 1, 0, 0]);
  const rehire = document.querySelector<HTMLInputElement>('input[type="radio"][value="rehire"]');
  assert.ok(rehire);
  if (!rehire.checked) await act(async () => rehire.click());
  assert.equal(dialog.disabled("Next"), false);
  await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.stage(), "Start");
  assert.equal(dialog.disabled("Start live run"), false);
  assert.equal(planned.mock.calls.length, 1);
  assert.deepEqual(executed.mock.calls, [[retained]]);
  await dialog.press("Start live run");
  const retried = readLaunchRecovery(window.sessionStorage, h.ACTOR_ID);
  assert.ok(retried);
  assert.notEqual(retried.commandId, retained.commandId);
  assert.notEqual(retried.target.startPlanId, retained.target.startPlanId);
  assert.deepEqual(planned.mock.calls[1], planned.mock.calls[0]);
  assert.deepEqual(executed.mock.calls, [[retained], [retried]]);
  assert.equal(readLaunchVerificationPlan(window.sessionStorage, h.ACTOR_ID)?.startPlanId, retried.target.startPlanId);
  assert.equal(dialog.disabled("Start live run"), true);
  await act(async () => retry.reject(new Error("Retry reply lost")));
  assert.deepEqual(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), retried);
  assert.deepEqual(closed.mock.calls, [[false]]);
  assert.deepEqual([planned.mock.calls.length, executed.mock.calls.length, checked.mock.calls.length, applied.mock.calls.length], [2, 2, 0, 0]);
});

it.each(["unknown outcome", "different command reply", "displaced session"] as const)("keeps the closed Rehire Start locked after a %s", async outcome => {
  const session = RunHistoryTargetSchema.parse({ profileId: "40000000-0000-4000-8000-000000000024", epoch: 1 });
  const { dialog, retained, dispatch, checked, planned, executed, applied, closed, render } = await pendingRehireStart(session);
  await closePendingRehire(dialog, closed);
  const currentSession = outcome === "displaced session" ? { ...session, epoch: session.epoch + 1 } : session;
  await render(0, currentSession, { onOpenChange: closed });
  if (outcome === "unknown outcome") await act(async () => dispatch.reject(new Error("Start reply lost")));
  else await act(async () => dispatch.resolve(rehireRefusal(outcome === "different command reply" ? h.CONFLICT.commandId : retained.commandId)));
  assert.match(dialog.text(), /A previous submission needs readback/u);
  assert.equal(dialog.disabled("Check result"), outcome === "displaced session");
  assert.equal(dialog.disabled("Next"), true);
  assert.deepEqual(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), retained);
  assert.deepEqual(readLaunchVerificationPlan(window.sessionStorage, h.ACTOR_ID)?.rehire, { session });
  assert.deepEqual(closed.mock.calls, [[false]]);
  assert.deepEqual([planned.mock.calls.length, executed.mock.calls.length, checked.mock.calls.length, applied.mock.calls.length], [1, 1, 0, 0]);
});

it("preserves a replacement saved submission when the closed Rehire Start is refused", async () => {
  const { dialog, retained, dispatch, checked, planned, executed, applied, closed } = await pendingRehireStart();
  await closePendingRehire(dialog, closed);
  await dialog.rerender({ open: true });
  const verification = readLaunchVerificationPlan(window.sessionStorage, h.ACTOR_ID);
  assert.ok(verification);
  const replacement = StartCommandRequestSchema.parse({ ...retained, commandId: "3a000000-0000-4000-8000-000000000003" });
  dismissLaunchRecovery(window.sessionStorage, retained);
  retainLaunchFinal(window.sessionStorage, replacement, verification, verification.rehire);
  await act(async () => dispatch.resolve(rehireRefusal(retained.commandId)));
  assert.deepEqual(readLaunchRecovery(window.sessionStorage, h.ACTOR_ID), replacement);
  assert.deepEqual(readLaunchVerificationPlan(window.sessionStorage, h.ACTOR_ID), verification);
  assert.equal(dialog.disabled("Next"), true);
  assert.deepEqual(closed.mock.calls, [[false]]);
  assert.deepEqual([planned.mock.calls.length, executed.mock.calls.length, checked.mock.calls.length, applied.mock.calls.length], [1, 1, 0, 0]);
});

async function closePendingRehire(dialog: ReturnType<typeof dialogControls>, closed: ReturnType<typeof vi.fn>) {
  assert.deepEqual(closed.mock.calls, []);
  await dialog.press("Close");
  assert.deepEqual(closed.mock.calls, [[false]]);
  await dialog.rerender({ open: false });
  assert.equal(document.querySelector('[role="dialog"]'), null);
}

function rehireRefusal(commandId: string) {
  return CommandResultSchema.parse({ state: "rejected", commandId, code: "RUN_START_PLAN_EXPIRED", message: "Expired." });
}

function ProfileSession({ profileTarget, children }: { profileTarget: RunHistoryTarget | undefined; children: ReactNode }) {
  const binding = useDashboardCommandBinding();
  assert.ok(binding);
  const value = profileTarget === undefined ? binding : { ...binding, authority: { ...binding.authority, profileTarget } };
  return createElement(CommandBindingContext.Provider, { value }, children);
}

function retainedDialogMount(client: DashboardClient, flow: RunStartWorkflow, onApplied: () => void) {
  const catalog = buildWorkflowCatalog([flow], { [flow.workflowId]: "served" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  remountRoot = root;
  return async (key: number, profileTarget: RunHistoryTarget | undefined, extra: Partial<ComponentProps<typeof RunStartDialog>> = {}) => {
    const dialog = createElement(RunStartDialog, { key, open: true, onOpenChange: () => undefined,
      catalog, panelWorkflowId: flow.workflowId, actorId: h.ACTOR_ID, onApplied, ...extra });
    const boundDialog = createElement(FixtureCommandBinding, { actorId: h.ACTOR_ID,
      children: createElement(ProfileSession, { profileTarget, children: dialog }) });
    await act(async () => root.render(createElement(ToastProvider, { children: createElement(DashboardClientProvider, { client, children: boundDialog }) })));
    for (let wait = 0; wait < 6; wait += 1) await h.settle();
  };
}

async function remountRetainedLive(kind: "Rehire" | "Rehire from another session" | "held live") {
  const descriptor = DESCRIPTORS.find(entry => entry.id === "onboarding");
  assert.ok(descriptor?.surfaces.inputRun);
  const flow = { ...typed, workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
    launchModes: kind === "held live" ? previewOnly.launchModes : conditional,
    inputRun: { state: "present" as const, surface: descriptor.surfaces.inputRun } };
  const plan = { ...h.planResponse("5a000000-0000-4000-8000-000000000001"), workflowId: descriptor.id, dryRun: false };
  const command = StartCommandRequestSchema.parse({ commandId: h.APPLIED.commandId, requestedBy: plan.plannedBy,
    requestedAt: "2026-08-26T21:00:00.000Z", source: "run-start", family: "start", type: "start-run",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  const session = RunHistoryTargetSchema.parse({ profileId: "40000000-0000-4000-8000-000000000024", epoch: 1 });
  retainLaunchFinal(window.sessionStorage, command, plan, kind === "held live" ? undefined : { session });
  const planned = vi.fn(async (request: unknown) => planFor(request));
  const executed = vi.fn(async () => h.APPLIED);
  const applied = vi.fn();
  const checked = vi.fn(async (..._args: Parameters<DashboardClient["startCommandResult"]>) => ({ state: "unavailable" as const }));
  const readProjectedRun = vi.fn(async () => { throw new Error("Unexpected run readback"); });
  const client = h.stubClient({ submitStartPlan: planned, executeCommand: executed, startCommandResult: checked,
    itemAttemptHistory: readProjectedRun, dashboardDay: readProjectedRun, runDetail: readProjectedRun, workbookList: async () => [],
    workbookCatalog: async () => [], workbookTypes: async () => [], workbookCompatibility: async () => ({ workflows: [], libraries: [] }) });
  const render = retainedDialogMount(client, flow, applied);
  const originalSession = kind === "held live" ? undefined : session;
  const profileTarget = kind === "Rehire from another session" ? { ...session, epoch: session.epoch + 1 } : originalSession;
  await render(0, originalSession);
  const dialog = dialogControls(async () => render(1, profileTarget));
  const original = document.querySelector('[role="dialog"]');
  assert.ok(original);
  if (kind !== "held live") assert.equal(dialog.disabled("Check result"), false);
  await dialog.rerender({});
  assert.equal(original.isConnected, false);
  assert.match(dialog.text(), /A previous submission needs readback/u);
  assert.deepEqual(checked.mock.calls, []);
  return { dialog, checked, command, session, assertLocked: () => {
    assert.deepEqual(readLaunchRecovery(window.sessionStorage, plan.plannedBy), command);
    assert.equal(readLaunchVerificationPlan(window.sessionStorage, plan.plannedBy)?.dryRun, false);
    assert.deepEqual([planned.mock.calls, executed.mock.calls, applied.mock.calls, readProjectedRun.mock.calls], [[], [], [], []]);
  } };
}

it("retains the exact live Rehire submission across remount when receipt evidence is unavailable", async () => {
  const { dialog, checked, command, session, assertLocked } = await remountRetainedLive("Rehire");
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Replay exact submission"), false);
  assert.equal(dialog.disabled("Check result"), false);
  await dialog.press("Check result");
  assert.equal(checked.mock.calls.length, 1);
  const [checkedCommand, dryRun, signal, checkedSession] = checked.mock.calls[0];
  assert.deepEqual([checkedCommand, dryRun, checkedSession], [command, false, session]);
  assert.ok(signal instanceof AbortSignal);
  assert.match(dialog.text(), /Rehire start could not be confirmed and stays locked/u);
  assert.equal(dialog.disabled("Next"), true);
  assert.equal(dialog.disabled("2 Start"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assertLocked();
});

it("retains the exact Rehire from another session submission across remount when receipt evidence is unavailable", async () => {
  const { dialog, checked, assertLocked } = await remountRetainedLive("Rehire from another session");
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Replay exact submission"), false);
  assert.equal(dialog.disabled("Check result"), true);
  const check = h.buttons().find(button => h.buttonName(button) === "Check result");
  assert.match(check?.parentElement?.querySelector('[role="status"]')?.textContent ?? "",
    /different profile session.*original session.*review the Queue.*Starting again is locked/u);
  assert.equal(dialog.disabled("Next"), true);
  assert.equal(dialog.disabled("2 Start"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  await dialog.press("Check result");
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Input");
  assert.equal(checked.mock.calls.length, 0);
  assert.doesNotMatch(dialog.text(), /Rehire start could not be confirmed and stays locked/u);
  assertLocked();
});

it("keeps a held generic live submission locked across remount", async () => {
  const { dialog, checked, assertLocked } = await remountRetainedLive("held live");
  assert.equal(dialog.disabled("Replay exact submission"), true);
  await dialog.press("Replay exact submission");
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Check result"), false);
  assert.equal(checked.mock.calls.length, 0);
  assertLocked();
});
