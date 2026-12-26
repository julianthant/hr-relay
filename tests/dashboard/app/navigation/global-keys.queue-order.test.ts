// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { useGlobalKeys } from "../../../../src/dashboard/app/navigation/global-keys.js";
import { rowBand, statusGroups } from "../../../../src/dashboard/surfaces/queue/queue-bands-model.js";
import { attentionQueueKeys, visibleQueueKeys } from "../../../../src/dashboard/surfaces/queue/queue-keyboard-model.js";
import type { QueueSurfaceWire } from "../../../../src/dashboard/surfaces/queue/queue-model.js";
import { createAwaitingQueueFixtures } from "../../../support/helpers/dashboard/awaiting-queue-fixtures.js";
import { queueParentFixture } from "../../../support/helpers/dashboard/queue-parent-fixture.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const NOW = "2026-08-14T17:00:00.000Z";
const ENDED = { state: "present", value: NOW };
const runId = (n: number): string => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const { surface } = createAwaitingQueueFixtures(runId(1), "a".repeat(64), "b".repeat(64), NOW);
const row = (n: number, input: Record<string, unknown>): QueueSurfaceWire => surface({ runId: runId(n), itemId: runId(n), ...input });

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

async function pressThrough(surfaces: readonly QueueSurfaceWire[], key: string, presses: number): Promise<readonly string[]> {
  const visited: string[] = [];
  function Queue() {
    const [selected, setSelected] = useState<string | undefined>();
    useGlobalKeys({
      onStartRun: () => undefined, selectedQueueKey: selected,
      visibleQueueKeys: visibleQueueKeys(surfaces, "attention", NOW), attentionQueueKeys: attentionQueueKeys(surfaces, "attention", NOW),
      onSelectQueueKey: next => {
        visited.push(next);
        setSelected(next);
      },
    });
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(Queue)));
  for (let press = 0; press < presses; press += 1) {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  }
  return visited;
}

it("steps j through the drawn queue order, members included", async () => {
  const members = [
    row(1, { status: "done", endedAt: ENDED, parent: queueParentFixture(runId(9)) }),
    row(3, { status: "queued", parent: queueParentFixture(runId(9)) }),
    row(5, { status: "failed", endedAt: ENDED, parent: queueParentFixture(runId(9)) }),
  ];
  const operation = row(9, {
    surfaceKind: "operation", status: "running", memberRunIds: members.map(member => String(member.runId)),
    memberRollup: { total: 3, terminal: 2, failed: 1 }, memberPreview: { state: "absent", reason: "this fixture names no member subjects" },
  });
  assert.deepEqual(await pressThrough([operation, ...members], "j", 4), [runId(9), runId(5), runId(3), runId(1)]);
});

it("steps n through every row the Needs you and Failed bands draw, blocked rows included", async () => {
  const surfaces = [
    row(1, { status: "running" }),
    row(2, { status: "awaiting-approval" }),
    row(3, { status: "done", endedAt: ENDED }),
    row(4, { status: "blocked" }),
    row(5, { status: "failed", endedAt: ENDED }),
  ];
  const bands = statusGroups(surfaces, { sort: "attention", order: "newest", nowIso: NOW }, row => rowBand(row)).filter(group => group.key === "attention" || group.key === "failed");
  const drawn = bands.flatMap(group => group.rows.map(drawnRow => String(drawnRow.runId)));
  assert.deepEqual(drawn, [runId(2), runId(4), runId(5)]);
  assert.deepEqual(await pressThrough(surfaces, "n", 4), [runId(2), runId(4), runId(5), runId(2)]);
});
