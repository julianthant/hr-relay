// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it } from "vitest";
import { queueItemKey } from "../../../../src/dashboard/surfaces/queue/queue-items-model.js";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { group, NOW, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, show } = queueSectionsHost();

const command = (key: string, label: string, icon: string, intent = "neutral") =>
  ({ key, label, icon, intent, kind: "command", command: key, expectedVersion: 1, placement: ["footer"] });
const PAUSE = command("pause", "Pause", "pause");
const RESUME = command("resume", "Resume", "resume");
const CANCEL = command("cancel", "Cancel run", "cancel", "destructive");
const RERUN = { key: "rerun", label: "Rerun", icon: "retry", intent: "primary", kind: "navigation", navigate: { kind: "rerun", expectedVersion: 1 }, placement: ["footer"] };

const calls: string[] = [];
let answer: Promise<void | boolean> | undefined;

async function draw(surfaces: readonly QueueSurfaceWire[], wells: readonly string[] = []): Promise<void> {
  calls.length = 0;
  answer = undefined;
  await show(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, state: { nowIso: NOW, openWells: new Set<string>(wells) },
    actionsOf: surface => surface.actions, workflowLabelOf: () => "Sections fixture",
    handlers: {
      onSelect: id => { calls.push(`select ${id}`); },
      onToggleWell: () => { calls.push("toggle"); },
      onAction: (action, target) => {
        calls.push(`${action.key} ${target.runId}`);
        return answer;
      },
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

it.each(["ordinary", "member"])("returns focus to the %s row opener on an early Resume and keeps it through replacement", async kind => {
  const [parent, ann, ben] = group(10, "August", "running", [["Ann", "running"], ["Ben", "done"]]);
  assert.ok(parent && ann && ben);
  const member = kind === "member";
  const showRow = (action: typeof PAUSE, rowRevision: number) => {
    const row = run(11, "Ann", "running", { parent: member ? ann.parent : null, rowRevision, actions: [{ ...action, expectedVersion: rowRevision }] });
    return member ? draw([parent, row, ben], [queueItemKey(parent)]) : draw([row]);
  };
  await showRow(PAUSE, 1);
  const pending = Promise.withResolvers<boolean>();
  answer = pending.promise;
  const [button] = buttonsOf(uuid(11));
  const opener = button?.closest("[data-demo-row-id]")?.querySelector("button[aria-pressed]");
  assert.ok(button && opener);
  await act(async () => button.click());
  assert.equal(button.getAttribute("aria-label"), "Resume");
  await act(async () => {
    button.focus();
    button.click();
  });
  assert.ok(document.activeElement === opener);
  assert.deepEqual(calls, [`pause ${uuid(11)}`]);
  await showRow(RESUME, 2);
  assert.ok(buttonsOf(uuid(11))[0] !== button);
  assert.ok(document.activeElement === opener);
  await act(async () => pending.resolve(true));
  assert.deepEqual(calls, [`resume ${uuid(11)}`]);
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

const LINK = { partitionDay: "2026-08-03", panelKind: "member", section: "logs", workflowId: "sections-fixture", label: "Contacts", status: "running" };

const FILING = { state: "filing", saveLabel: "Saved", current: { ...LINK, label: "OnBase Emergency Contact", runId: uuid(12), attempt: 1, version: 1 } };

function documentBatch(annExtra: Record<string, unknown>, filing?: typeof FILING) {
  const [parent, ann] = group(10, "Contact form", "running", [["Ann", "running"]]);
  assert.ok(parent && ann);
  const person = (page: number, title: string, runId: string) => ({ kind: "record", record: { runId: uuid(10), recordId: `${"a".repeat(64)}#emergency-contact#${String(page)}` },
    title, status: "running", statusLabel: "Saving", childRunIds: runId === uuid(10) ? [] : [runId], target: { ...LINK, runId } });
  const children = filing === undefined ? [uuid(11)] : [uuid(11), filing.current.runId];
  const batch = QueueSurfaceWireSchema.parse({ ...parent, actions: [CANCEL],
    recordMembers: { runIds: children, members: [{ ...person(1, "Ann", uuid(11)), childRunIds: children, filing }, person(2, "Ben", uuid(10))] } });
  return { batch, surfaces: [batch, run(11, "Ann", "running", { parent: ann.parent, ...annExtra })] };
}

it("gives a person of a document batch the buttons of their own run, and none before that run exists", async () => {
  const { batch, surfaces } = documentBatch({ actions: [PAUSE, CANCEL] });
  await draw(surfaces, [queueItemKey(batch)]);
  const buttons = (page: number) => [...host.querySelectorAll<HTMLButtonElement>(`tr[data-queue-record-id$="#${String(page)}"] [data-queue-row-actions] button`)];
  assert.deepEqual(buttons(1).map(button => button.getAttribute("aria-label")), ["Pause", "Cancel run"]);
  assert.equal(buttons(2).length, 0);
  await act(async () => buttons(1)[1]?.click());
  assert.deepEqual(calls, [`cancel ${uuid(11)}`]);
});

it.each([
  { name: "a paused run", state: "paused", filing: undefined, word: "Paused", still: true },
  { name: "a run that is about to pause", state: "pause-pending", filing: undefined, word: "Pausing", still: false },
  { name: "a paused run whose filing is under way", state: "paused", filing: FILING, word: "Running", still: false },
])("states $name of a person of a document batch", async ({ state, filing, word, still }) => {
  const { batch, surfaces } = documentBatch({ actions: [RESUME, CANCEL], pauseControl: { state, expectedVersion: 1 } }, filing);
  await draw(surfaces, [queueItemKey(batch)]);
  const line = host.querySelector('tr[data-queue-record-id$="#1"]');
  const shown = line?.querySelector("[data-queue-member-word]");
  assert.equal(shown?.textContent, word);
  assert.equal(shown?.querySelector("svg.lucide-pause") !== null, still);
  assert.equal(shown?.querySelector("svg.animate-spin") !== null, !still);
  assert.match(line?.querySelector("button[aria-pressed]")?.getAttribute("aria-label") ?? "", new RegExp(`${word.toLowerCase()}$`, "u"));
});

it("retries every failed person once when Retry is clicked again before the answer", async () => {
  const retry = { ...command("retry-member", "Retry", "retry"), command: "retry" };
  const [parent, ann, ben] = group(10, "August", "failed", [["Ann", "failed"], ["Ben", "failed"]]);
  assert.ok(parent && ann && ben);
  await draw([parent, run(11, "Ann", "failed", { parent: ann.parent, actions: [retry] }), run(12, "Ben", "failed", { parent: ben.parent, actions: [retry] })]);
  const sent = Promise.withResolvers<void>();
  answer = sent.promise;
  const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="Retry 2 failed"]');
  await act(async () => button()?.click());
  await act(async () => button()?.click());
  assert.deepEqual(calls, [`retry-member ${uuid(11)}`, `retry-member ${uuid(12)}`]);
  assert.equal(button()?.disabled, true);
  await act(async () => sent.resolve());
  assert.equal(button()?.disabled, false);
});
