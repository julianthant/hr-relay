import assert from "node:assert/strict";
import { it } from "vitest";
import { verifyShellCommandEffect } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { FIXTURE_DAY_WIRE } from "../../../support/fixtures/dashboard/fixture-queue.js";

const CHILD_ID = RunIdSchema.parse("88888888-8888-4888-8888-888888888888");
const roots = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => row.parent === null && row.pause === undefined && row.surfaceKind === "single");
const root = roots[0];
const other = roots[1];
assert.ok(root !== undefined && other !== undefined);
const pause = { state: "paused" as const, commandId: "99999999-9999-4999-8999-999999999999", requestedAt: root.updatedAt, pausedAt: root.updatedAt };

function resumeWorld(childPaused: boolean) {
  assert.ok(root !== undefined && other !== undefined);
  const resumedRoot = { ...root, rowRevision: root.rowRevision + 1, actions: [] };
  const child = { ...resumedRoot, runId: CHILD_ID, ...(childPaused ? { pause } : {}),
    parent: { runId: root.runId, visibility: "inline", partitionDay: FIXTURE_DAY_WIRE.day, workflowId: root.workflowId,
      label: "Batch", title: "Batch", panelKind: "group", status: "running" } };
  const queueSurfaces = [resumedRoot, child, ...FIXTURE_DAY_WIRE.queueSurfaces.filter(row => row.runId !== root.runId)];
  const history = FIXTURE_DAY_WIRE.attemptHistory, rootEntry = history?.find(entry => entry.runId === root.runId);
  const attemptHistory = history === undefined || rootEntry === undefined ? {} : { attemptHistory: [...history, { ...rootEntry, runId: CHILD_ID }] };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async () => Response.json({ ...FIXTURE_DAY_WIRE, queueSurfaces, ...attemptHistory }) });
  const command = CommandRequestSchema.parse({ family: "run", type: "resume", commandId: "77777777-7777-4777-8777-777777777777", source: "queue",
    requestedBy: "local-operator", requestedAt: "2026-08-03T12:00:00.000Z", target: { runId: root.runId, expectedVersion: root.rowRevision } });
  return { client, command, rootTarget: { family: "run" as const, runId: root.runId }, childTarget: { family: "run" as const, runId: CHILD_ID } };
}

it.each(["applied", "already-applied"] as const)("confirms a batch Resume's %s result only after each resumed run reads back unpaused", async state => {
  const { client, command, rootTarget, childTarget } = resumeWorld(false);
  const reply = { state, commandId: command.commandId, affectedTargets: [rootTarget, childTarget] };

  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, command, reply)).state, "matched");
});

it("refuses a batch Resume whose resumed child still reads back paused", async () => {
  const { client, command, rootTarget, childTarget } = resumeWorld(true);
  const reply = { state: "applied" as const, commandId: command.commandId, affectedTargets: [rootTarget, childTarget] };

  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, command, reply)).state, "mismatch");
});

it("refuses a batch Resume whose result names a run outside the batch", async () => {
  assert.ok(other !== undefined);
  const { client, command, rootTarget } = resumeWorld(false);
  const reply = { state: "applied" as const, commandId: command.commandId, affectedTargets: [rootTarget, { family: "run" as const, runId: other.runId }] };

  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, command, reply)).state, "mismatch");
});
