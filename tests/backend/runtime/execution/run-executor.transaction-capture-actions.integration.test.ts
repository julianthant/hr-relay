import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { createDiagnosticCaptureService } from "../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { createRunBrowserScreenshotCapture } from "../../../../src/backend/logs/diagnostics/run-diagnostic-capture.js";
import type { RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail-types.js";
import { buildRunLogsSection } from "../../../../src/backend/runs/queries/run-logs.js";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { recordBrowserAction } from "../../../../src/backend/systems/browser-shared/action-notes.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createFinalizationTerminalTestWorld } from "../../../support/helpers/backend/finalization-terminal-world.js";
import { FINALIZATION_ITEM_ID, FINALIZATION_NODE, FINALIZATION_RUN_ID, FINALIZATION_WORKFLOW_ID } from "../../../support/helpers/kuali-finalization-fixtures.js";
import { separationsKualiFinalizationDescriptor } from "../../../support/helpers/registered-workflows.js";
import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";

const { signal, harness, executorDependencies, enqueueFromComparison, parkApproveAndReclaim, cleanup } = createFinalizationTerminalTestWorld();
afterEach(async () => { vi.restoreAllMocks(); await cleanup(); });

describe("required transaction Screenshot action persistence", () => {
  for (const boundary of ["before-submit", "after-submit"] as const) it(`refuses ${boundary} action persistence failure before settlement`, async () => {
    const value = await harness();
    const claimed = await parkApproveAndReclaim(value);
    const original = value.sessions.withTransactionDriver.bind(value.sessions);
    const withDriver: typeof value.sessions.withTransactionDriver = (...args) => {
      const [need, instance, signal, { operation, screenshotOwner: owner }] = args;
      return original(need, instance, signal, { operation:
        (driver, ownership, capture) => operation(driver, ownership, async point => {
          await capture(point);
          if (point === boundary) assert.equal(recordBrowserAction("screenshot", "kuali.task-capture", "fixture-bundle:fixture-artifact"), true);
        }), screenshotOwner: owner });
    };
    vi.spyOn(value.sessions, "withTransactionDriver").mockImplementation(withDriver);
    const notes = createNoteTimelineWriter({ repository: value.database.authority.timelineEvents, clock: value.clock });
    const outcome = await value.bound(() => executeClaimedRun({ ...executorDependencies(value), taskNotes: {
      ...notes,
      emitRunAction(input, run) {
        if (input.action.kind === "screenshot") throw new Error("synthetic Screenshot action persistence failure");
        return notes.emitRunAction(input, run);
      },
    } }, { ...claimed, signal }));
    assert.equal(outcome.state, boundary === "before-submit" ? "failed" : "parked-write");
    const intents = value.database.authority.writeIntents.listByRun(FINALIZATION_RUN_ID);
    assert.equal(intents.length, boundary === "before-submit" ? 0 : 1);
    if (boundary === "after-submit") {
      assert.equal(intents[0]?.status, "parked");
      assert.ok(value.world.events.some(event => event.startsWith("read-back-finalization:")));
    }
    assert.equal(value.world.events.filter(event => event.startsWith("commit:")).length, boundary === "before-submit" ? 0 : 1);
    assert.equal(value.database.authority.runCheckpoints.latest(FINALIZATION_WORKFLOW_ID, FINALIZATION_ITEM_ID, FINALIZATION_NODE), undefined);
    assert.equal(value.database.authority.timelineEvents.page({ runId: FINALIZATION_RUN_ID, limit: 100 }).some(event => event.payload.kind === "operation-confirmed"), false);
  });
});

describe("transaction screenshots in Logs", () => {
  for (const dryRun of [true, false]) it(`opens Logs with each screenshot on its step after a ${dryRun ? "dry run" : "submitted run"}`, async () => {
    const captures: ReturnType<typeof createRunBrowserScreenshotCapture>[] = [];
    const value = await harness({ screenshotCapture: { capture: async context => { await captures[0]?.capture(context); } } });
    const { database, clock, profile } = value;
    using logFiles = bindFixtureLogFiles(database, profile);
    const claimed = dryRun ? enqueueFromComparison(value, true, true) : await parkApproveAndReclaim(value);
    const artifacts = createContentAddressedArtifactWriter({ admission: profile.admission });
    await artifacts.ready;
    captures.push(createRunBrowserScreenshotCapture({ service: createDiagnosticCaptureService({ artifacts, authority: database.authority, clock, ids: sequentialIdFactory("d") }) }));
    const taskNotes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
    const outcome = await value.bound(() => executeClaimedRun({ ...executorDependencies(value), taskNotes }, { ...claimed, signal }));
    assert.deepEqual(outcome, { state: "done", runId: FINALIZATION_RUN_ID });

    const authority = database.authority.runs.get(FINALIZATION_RUN_ID);
    assert.ok(authority);
    const deps = { timeline: { ...database.authority.timelineEvents, ...logFiles.reader }, projection: { runLogSnapshot: () => ({ entries: [] }) },
      descriptors: { resolve: () => separationsKualiFinalizationDescriptor } } as unknown as RunDetailQueryDeps;
    const section = buildRunLogsSection(deps, FINALIZATION_RUN_ID, undefined, { authority });
    assert.ok(section.section === "logs");
    const shown = (section.payload.rows ?? []).flatMap(row => row.kind === "note" && row.note.screenshot !== undefined
      ? [{ nodeId: row.native?.nodeId, bundleId: row.note.screenshot.bundleId }] : []);
    const saved = shown.map(({ bundleId }) => ({ bundleId,
      nodeId: database.authority.diagnosticBundles.get(bundleId)?.redaction.fields.filter(field => field.state === "allowed").find(field => field.key === "nodeId")?.value }));
    assert.deepEqual(shown.map(({ nodeId, bundleId }) => ({ bundleId, nodeId })), saved);
    assert.ok(shown.some(({ nodeId }) => nodeId === FINALIZATION_NODE));
    assert.equal(value.world.events.filter(event => event.startsWith("commit:")).length, dryRun ? 0 : 1);
  });
});
