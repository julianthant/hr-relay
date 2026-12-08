import assert from "node:assert/strict";
import { it } from "vitest";
import { verifyShellCommandEffect } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { FIXTURE_DAY_WIRE } from "../../../support/fixtures/dashboard/fixture-queue.js";

const CHILD_ID = RunIdSchema.parse("88888888-8888-4888-8888-888888888888");
const GRANDCHILD_ID = RunIdSchema.parse("66666666-6666-4666-8666-666666666666");
const COMMAND_ID = "77777777-7777-4777-8777-777777777777";
const roots = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => row.parent === null && row.pause === undefined && row.surfaceKind === "single");
const root = roots[0];
const other = roots[1];
assert.ok(root !== undefined && other !== undefined);
const CHILD_VERSION = 4;
const pause = { origin: "operator", state: "paused", commandId: "99999999-9999-4999-8999-999999999999", requestedAt: root.updatedAt, pausedAt: root.updatedAt } as const;
type Change = Readonly<{ runId: string; before: number; after: number }>;
type World = Readonly<{ childPaused?: boolean; childRevision?: number; selected?: "root" | "child";
  evidence?: readonly Change[] | "unavailable"; evidenceTarget?: Readonly<{ runId?: string; expectedVersion?: number }> }>;

const rootChange: Change = { runId: root.runId, before: root.rowRevision, after: root.rowRevision + 1 };
const childChange: Change = { runId: CHILD_ID, before: CHILD_VERSION - 1, after: CHILD_VERSION };
const grandchildChange: Change = { runId: GRANDCHILD_ID, before: CHILD_VERSION - 1, after: CHILD_VERSION };
const run = (runId: string) => ({ family: "run" as const, runId: RunIdSchema.parse(runId) });

function resumeWorld({ childPaused = false, childRevision = CHILD_VERSION, selected = "root", evidence = [rootChange, childChange], evidenceTarget }: World = {}) {
  assert.ok(root !== undefined);
  const resumedRoot = { ...root, rowRevision: root.rowRevision + 1, actions: [] };
  const parentOf = (runId: string) => ({ runId, visibility: "inline", partitionDay: FIXTURE_DAY_WIRE.day, workflowId: root.workflowId,
    label: "Batch", title: "Batch", panelKind: "group", status: "running" });
  const child = { ...resumedRoot, runId: CHILD_ID, rowRevision: childRevision, ...(childPaused ? { pause } : {}), parent: parentOf(root.runId) };
  const grandchild = { ...resumedRoot, runId: GRANDCHILD_ID, rowRevision: CHILD_VERSION, parent: parentOf(CHILD_ID) };
  const queueSurfaces = [resumedRoot, child, grandchild, ...FIXTURE_DAY_WIRE.queueSurfaces.filter(row => row.runId !== root.runId)];
  const history = FIXTURE_DAY_WIRE.attemptHistory, rootEntry = history?.find(entry => entry.runId === root.runId);
  const attemptHistory = history === undefined || rootEntry === undefined ? {} : { attemptHistory: [...history, { ...rootEntry, runId: CHILD_ID }, { ...rootEntry, runId: GRANDCHILD_ID }] };
  const target = selected === "root" ? { runId: root.runId, expectedVersion: root.rowRevision } : { runId: CHILD_ID, expectedVersion: CHILD_VERSION - 1 };
  const served = evidence === "unavailable" ? { state: "unavailable" }
    : { state: "recorded", commandId: COMMAND_ID, target: { ...target, ...evidenceTarget }, changes: evidence };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url: string) =>
    Response.json(url.includes("/resume-result") ? served : { ...FIXTURE_DAY_WIRE, queueSurfaces, ...attemptHistory }) });
  const command = CommandRequestSchema.parse({ family: "run", type: "resume", commandId: COMMAND_ID, source: "queue",
    requestedBy: "local-operator", requestedAt: "2026-08-03T12:00:00.000Z", target });
  return { client, command };
}

const REPLY_STATES = ["applied", "already-applied"] as const;
const verify = async (world: World, state: typeof REPLY_STATES[number], affected: readonly string[]) => {
  const { client, command } = resumeWorld(world);
  const reply = { state, commandId: command.commandId, affectedTargets: affected.map(run) };
  return (await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, command, reply)).state;
};

it.each(REPLY_STATES)("confirms a batch Resume's %s result when the recorded changes match each resumed run", async state => {
  assert.equal(await verify({}, state, [root.runId, CHILD_ID]), "matched");
});

it.each(REPLY_STATES)("confirms a batch Resume's %s result after a worker claims the resumed child", async state => {
  assert.equal(await verify({ childRevision: CHILD_VERSION + 1 }, state, [root.runId, CHILD_ID]), "matched");
});

it.each(REPLY_STATES)("confirms a nested Resume's %s result that names only the selected run", async state => {
  assert.equal(await verify({ selected: "child", evidence: [childChange] }, state, [CHILD_ID]), "matched");
});

it.each(REPLY_STATES.flatMap(state => [
  { state, name: "a nested Resume reporting its grandchild", world: { selected: "child", evidence: [childChange, grandchildChange] }, affected: [CHILD_ID, GRANDCHILD_ID] },
  { state, name: "a nested Resume reporting a grandchild the command never changed", world: { selected: "child", evidence: [childChange] }, affected: [CHILD_ID, GRANDCHILD_ID] },
  { state, name: "a batch Resume reporting a child the command never changed", world: { evidence: [rootChange] }, affected: [root.runId, CHILD_ID] },
  { state, name: "a batch Resume omitting a child it resumed", world: {}, affected: [root.runId] },
  { state, name: "a batch Resume whose evidence is unavailable", world: { evidence: "unavailable" }, affected: [root.runId, CHILD_ID] },
  { state, name: "a batch Resume whose evidence targets another run", world: { evidenceTarget: { runId: other.runId },
    evidence: [{ ...rootChange, runId: other.runId }, childChange] }, affected: [root.runId, CHILD_ID] },
  { state, name: "a batch Resume whose evidence starts at another version", world: { evidenceTarget: { expectedVersion: rootChange.after },
    evidence: [{ ...rootChange, before: rootChange.after, after: rootChange.after + 1 }, childChange] }, affected: [root.runId, CHILD_ID] },
  { state, name: "a batch Resume whose child still reads back paused", world: { childPaused: true }, affected: [root.runId, CHILD_ID] },
  { state, name: "a batch Resume whose child reads back before its recorded version", world: { childRevision: CHILD_VERSION - 1 }, affected: [root.runId, CHILD_ID] },
  { state, name: "a batch Resume naming a run outside the batch", world: { evidence: [rootChange, { ...childChange, runId: other.runId }] }, affected: [root.runId, other.runId] },
] satisfies readonly { state: typeof REPLY_STATES[number]; name: string; world: World; affected: readonly string[] }[]))("refuses $name ($state)", async ({ state, world, affected }) => {
  assert.equal(await verify(world, state, affected), "mismatch");
});

it.each([true, false])("confirms an exact bulk Resume member from its own recorded change (replayed %s)", async replayed => {
  const { client, command } = resumeWorld({ evidence: [rootChange] });
  const reply = { outcome: "applied" as const, runId: RunIdSchema.parse(root.runId), commandId: command.commandId, replayed, detail: "Resumed" };

  assert.equal((await verifyShellCommandEffect(client, FIXTURE_DAY_WIRE.day, command, reply)).state, "matched");
});
