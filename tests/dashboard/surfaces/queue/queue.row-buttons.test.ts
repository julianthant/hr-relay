// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it } from "vitest";
import { queueItemKey } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import type { QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { group, NOW, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, show } = queueSectionsHost();

const command = (key: string, label: string, icon: string, intent = "neutral") =>
  ({ key, label, icon, intent, kind: "command", command: key, expectedVersion: 1, placement: ["footer"] });
const PAUSE = command("pause", "Pause", "pause");
const RESUME = command("resume", "Resume", "resume");
const CANCEL = command("cancel", "Cancel run", "cancel", "destructive");
const RERUN = { key: "rerun", label: "Rerun", icon: "retry", intent: "primary", kind: "navigation", navigate: { kind: "rerun", expectedVersion: 1 }, placement: ["footer"] };

const calls: string[] = [];

async function draw(surfaces: readonly QueueSurfaceWire[], wells: readonly string[] = []): Promise<void> {
  calls.length = 0;
  await show(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>(wells) },
    actionsOf: surface => surface.actions, workflowLabelOf: () => "Sections fixture",
    handlers: {
      onSelect: id => { calls.push(`select ${id}`); },
      onToggleWell: () => { calls.push("toggle"); },
      onAction: (action, target) => { calls.push(`${action.key} ${target.runId}`); },
    },
  }));
}

const buttonsOf = (runId: string) => [...host.querySelectorAll<HTMLButtonElement>(`[data-demo-row-id="${runId}"] [data-queue-row-actions] button`)];

const CASES: readonly (readonly [string, string, readonly { key: string }[], readonly string[]])[] = [
  ["a running run", "running", [PAUSE, CANCEL], ["Pause", "Cancel run"]],
  ["a paused run", "running", [RESUME, CANCEL], ["Resume", "Cancel run"]],
  ["a finished run", "done", [RERUN], ["Rerun"]],
  ["a failed run", "failed", [RERUN], ["Rerun"]],
  ["an unclear save with nothing served", "blocked", [], []],
  ["an unclear save that can only be cancelled", "blocked", [CANCEL], ["Cancel run"]],
];

it.each(CASES)("shows only the served buttons for %s and presses them without opening the run", async (_name, status, actions, labels) => {
  await draw([run(1, "Ann", status, { actions })]);
  const buttons = buttonsOf(uuid(1));
  assert.deepEqual(buttons.map(button => button.getAttribute("aria-label")), labels);
  for (const button of buttons) await act(async () => button.click());
  assert.deepEqual(calls, actions.map(action => `${action.key} ${uuid(1)}`));
});

it("presses a person's own button without opening the person or folding the group", async () => {
  const [parent, ...people] = group(10, "August", "running", [["Ann", "running"], ["Ben", "done"]]);
  assert.ok(parent);
  const [ann, ben] = people;
  assert.ok(ann && ben);
  await draw([parent, run(11, "Ann", "running", { parent: ann.parent, actions: [CANCEL] }), ben], [queueItemKey(parent)]);
  const line = host.querySelector(`tr[data-demo-row-id="${uuid(11)}"]`);
  const button = line?.querySelector<HTMLButtonElement>('[role="group"][aria-label="Actions for Ann"] button[aria-label="Cancel run"]');
  assert.ok(button);
  await act(async () => button.click());
  assert.deepEqual(calls, [`cancel ${uuid(11)}`]);
});
