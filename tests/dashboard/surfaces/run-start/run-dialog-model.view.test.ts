import assert from "node:assert/strict";
import { it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { createSpreadsheetWiringAdapter } from "../../../../src/dashboard/state/spreadsheet-wiring-adapter.js";
import type { LaunchGates, RunDialogState } from "../../../../src/dashboard/surfaces/run-start/run-dialog-model.js";
import { initialRunDialogState, visibleRunDialog } from "../../../../src/dashboard/surfaces/run-start/run-dialog-state.js";
import { runDialogView } from "../../../../src/dashboard/surfaces/run-start/run-dialog-view.js";
import { freshLaunchDraft } from "../../../../src/dashboard/surfaces/run-start/run-launch-draft-model.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";

const client = createDashboardClient({ baseUrl: "http://relay.test" });
const adapter = createSpreadsheetWiringAdapter(client);
const noop = () => undefined;
const display = {
  input: {
    workflow: undefined, workflowId: "person-lookup", inputRun: { state: "absent", reason: "No input." },
    pdfSurface: undefined,
    pdfInput: { draft: null, picks: {}, loading: false, error: null, retryable: false, restore: noop, pick: noop,
      reset: noop, choose: async () => {}, retry: noop, clear: noop, remove: noop },
    draft: freshLaunchDraft(undefined), typedValues: {}, typedInputRef: { current: null },
    preview: { entries: [], submissions: [], problem: null }, busy: false, sending: false, recovery: null,
    spreadsheets: {
      library: { ...adapter.snapshot(), adapter, key: null, draft: undefined },
      selectedWorkflow: undefined, workbookReference: undefined, workbookCheck: undefined, requiredTypes: [],
      referenceId: undefined, compatibilityMissing: false, referenceSources: [],
      checkSheets: [], checkPending: false, checkSelections: [], worksheetSources: [],
    },
    savedRows: {
      rowCapability: undefined, rowReference: undefined, rowLibrary: undefined, rowIdentity: "",
      workbookRows: {
        authority: { client, identity: "", authority: client, enabled: false, ready: false, libraryId: "",
          version: undefined, keyFieldId: undefined, selectedSheetIds: undefined },
        state: "idle", choices: [], error: null,
      },
      rowsToRun: [],
    },
  },
  stepsView: { snapshot: null, rows: [], selectedStepKeys: [], manualRows: [], forcedByStep: new Map(),
    handOffByStep: new Map(), openRows: [], multiSubject: false, inputDriven: () => false, stepsFailure: null, copiedOmissions: {} },
  isRerun: false, workflows: [], steps: [], customizeSteps: false, defaultStepKeys: [],
  priority: "bulk", typedOcr: false, browserMode: "headless", launchModes: { state: "live" as const, supportsDryRun: true }, supportsDryRun: true, dryRunDescription: "", dryRun: true,
  launchFields: [], checks: { state: "ready", rows: [] }, typedDeclaration: undefined,
  sourceError: null, recoveryError: null, readback: false, error: null, sentOmittedSteps: [], planOmittedSteps: [],
  blockedReason: null, stepsBlockedReason: null, optionsBlockedReason: null,
} satisfies Parameters<typeof runDialogView>[3];

const gates: LaunchGates = {
  next: null, inputBlocked: false, stepsBlocked: false, optionsBlocked: false, rerunInputBlocked: false,
  checksBlocked: false, referencesUnavailable: false, omissionMismatch: false, plannedCount: 1, dryRun: true,
};

it("lets the current plan drive the final stage and drops its display and button state after a draft change", () => {
  const hash = "a".repeat(64);
  const plan = StartPlanWireSchema.parse({
    wireVersion: 1, startPlanId: "5a000000-0000-4000-8000-000000000001", workflowId: "person-lookup",
    expectedVersion: 4, expiresAt: "2026-08-26T21:47:03.000Z", dryRun: false, priority: "bulk",
    plannedBy: "local-operator", configSnapshotId: "c0000000-0000-4000-8000-000000000001",
    fingerprints: { descriptorFingerprint: hash, configFingerprint: hash, ingressSchemaHash: hash, canonicalInputSchemaHash: hash, inputFingerprint: hash },
    planned: [{ logicalKey: "entry:1", title: "Ada Lovelace", matchKey: "eid:E1234567" }], refused: [],
  });
  const request = StartPlanRequestSchema.parse({ workflowId: "person-lookup", submissions: [{ eid: "10812345" }],
    dryRun: false, browserMode: "headless", captureBrowserScreenshots: false });
  const state: RunDialogState = { ...initialRunDialogState, stage: "Start", shown: { for: "original", plan, request, expired: true } };

  const current = runDialogView(visibleRunDialog(state, "original"), gates, "original", display);
  assert.equal(current.currentStage, "Start");
  assert.equal(current.showChecks, true);
  assert.equal(current.onLastStage, true);
  assert.equal(current.plan, plan);
  assert.equal(current.expiredPlan, true);
  assert.equal(current.primary.label, "Start live run");

  const changed = runDialogView(visibleRunDialog(state, "edited"), gates, "edited", display);
  assert.equal(changed.plan, null);
  assert.equal(changed.expiredPlan, false);
  assert.equal(changed.primary.label, "Start dry run");
});
