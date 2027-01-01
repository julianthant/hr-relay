import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { prepareDashboardStartupQueue } from "../../../../../src/backend/app/composition/dashboard/disposable-replay.js";
import { requireLifecycleApplied } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../../src/backend/runs/settings/run-settings.js";
import { testAdmittedWorker } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { settingsFixture } from "../../../../support/helpers/backend/settings-activation-fixture.js";
import { resolveInstances } from "../../../../../src/backend/runs/start/plan.js";
import { workflowPlanning, workflowProjections } from "../../../../../src/workflow-kit/workflow.js";
import { separationsDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { compositionQueuedRun } from "../../../../support/helpers/separations-composition-fixtures.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";

const clone = vi.hoisted((): { workspace: string | undefined } => ({ workspace: undefined }));
vi.mock("../../../../../src/backend/app/config/runtime-isolation.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../../src/backend/app/config/runtime-isolation.js")>();
  return { ...actual, get runtimeProfile() { return clone.workspace === undefined ? actual.runtimeProfile : "development"; },
    get disposableProfileWorkspace() { return clone.workspace; } };
});

it("refuses a hold on another workspace and keeps its queued job available", async () => {
  const f = await settingsFixture();
  try {
    const { runId } = f.create().envelope;
    clone.workspace = `${f.root}-disposable`;
    assert.throws(() => prepareDashboardStartupQueue(f.root, f.database, f.service), /copy-signin-disposable-replay-required/u);
    assert.equal(f.database.authority.runs.get(runId)?.pause, undefined);
  } finally { clone.workspace = undefined; await f.close(); }
});

it("holds copied queued jobs before a worker can claim them and allows a fresh dry run", async () => {
  const f = await settingsFixture();
  try {
    const { id: workflow, code, version: descriptorVersion, contractFingerprint } = separationsDescriptor;
    const { input } = RunRecordSchema.parse(compositionQueuedRun());
    const matchKey = workflowPlanning(separationsDescriptor).matchKey(input.parsed.value);
    const resolvedInstance = resolveInstances(separationsDescriptor, undefined);
    const create = (dryRun: boolean) => f.create({ workflow, code, descriptorVersion, contractFingerprint, matchKey, resolvedInstance, input, dryRun });
    const copied = create(false), queued = create(true), stopped = create(true);
    const stoppedPause = requireLifecycleApplied(f.service.pause({ commandId: randomUUID(), runId: stopped.envelope.runId,
      expectedVersion: stopped.version, origin: "shutdown" }));
    const worker = testAdmittedWorker(f.database, f.clock,
      { path: f.path, workflow, poolIndex: 1, browserSystems: workflowProjections(separationsDescriptor).systems });
    const claim = () => f.service.claimNext({ commandId: randomUUID(), workerId: worker.workerId,
      workflow, runtimeConfig: selectRunRuntime(f.database.authority) });
    clone.workspace = f.root;
    for (const boot of ["first boot", "reopen"]) {
      prepareDashboardStartupQueue(f.root, f.database, f.service);
      assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } }, boot);
      for (const run of [copied, queued, stopped]) {
        const { runId } = run.envelope;
        const stored = f.database.authority.runs.get(runId);
        assert.equal(stored?.pause?.state, "paused", boot);
        assert.equal(stored?.claimGeneration, 0, boot);
        assert.deepEqual(f.database.authority.writeIntents.listByRun(runId), [], boot);
      }
      assert.deepEqual(f.database.authority.runs.get(stopped.envelope.runId), stoppedPause, boot);
    }
    const started = create(true);
    const claimed = requireLifecycleApplied(claim());
    assert.equal(claimed.envelope.runId, started.envelope.runId);
    assert.equal(claimed.envelope.dryRun, true);
    for (const run of [copied, queued]) {
      assert.equal(f.database.authority.runs.get(run.envelope.runId)?.pause?.state, "paused");
    }
    assert.deepEqual(f.database.authority.runs.get(stopped.envelope.runId), stoppedPause);
  } finally { clone.workspace = undefined; await f.close(); }
});
