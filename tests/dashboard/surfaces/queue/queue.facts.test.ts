// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it } from "vitest";
import { QueuePanel } from "../../../../src/dashboard/surfaces/queue/queue.js";
import type { QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { NOW, queueSectionsHost, run, uuid } from "../../../support/helpers/dashboard/queue-sections-fixtures.js";

const { host, show } = queueSectionsHost();
const opened: string[] = [];

const served = (...pairs: readonly (readonly [string, string])[]) =>
  ({ facts: { state: "present", value: pairs.map(([label, value]) => ({ label, value })) } });

async function draw(surfaces: readonly QueueSurfaceWire[], selectedRunId?: string): Promise<void> {
  opened.length = 0;
  await show(createElement(QueuePanel, {
    surfaces, panel: { panelLabel: "Sections fixture" }, actionsOf: surface => surface.actions, workflowLabelOf: () => "Sections fixture",
    state: { nowIso: NOW, openWells: new Set<string>(), ...(selectedRunId === undefined ? {} : { selectedRunId }) },
    handlers: { onSelect: id => { opened.push(id); } },
  }));
}

const line = () => host.querySelector("[data-queue-facts]");
const values = () => [...host.querySelectorAll("[data-queue-fact-value]")].map(value => value.textContent);

const PERSON = served(["EID", "10000001"], ["HR status", "Active"]);

it.each(["queued", "running", "awaiting-approval", "blocked", "failed", "interrupted", "done", "partial", "cancelled"])("shows the facts of a %s run under its name, selected or not", async status => {
  const ann = run(1, "Ann", status, PERSON);
  for (const selected of [undefined, uuid(1)]) {
    await draw([ann], selected);
    assert.equal(line()?.textContent, "EID 10000001 · HR status: Active");
    assert.equal(line()?.parentElement?.previousElementSibling?.querySelector("[data-demo-row-title]")?.textContent, "Ann");
  }
});

it.each([
  { fact: ["EID", "10000001"], text: "EID 10000001", hover: "EID: 10000001" },
  { fact: ["Start date", "09/01/2026"], text: "Starts 09/01/2026", hover: "Start date: 09/01/2026" },
  { fact: ["Separation date", "09/01/2026"], text: "Separation 09/01/2026", hover: "Separation date: 09/01/2026" },
  { fact: ["People", "12"], text: "People 12", hover: "People: 12" },
  { fact: ["Department", "Housing"], text: "Department: Housing", hover: "Department: Housing" },
] as const)("reads $text", async ({ fact, text, hover }) => {
  await draw([run(1, "Ann", "done", served(fact))]);
  assert.equal(line()?.textContent, text);
  assert.equal(line()?.getAttribute("data-hover-label"), hover);
});

it("hides the label of a fact that is understood alone from the eye only", async () => {
  await draw([run(1, "Ann", "done", PERSON)]);
  assert.deepEqual([...host.querySelectorAll("[data-queue-facts] .sr-only")].map(label => label.textContent), ["HR status: "]);
});

it("shows three facts at most and no line without facts", async () => {
  await draw([run(1, "Ann", "done", served(["EID", "10000001"], ["HR status", "Active"], ["Department", "Housing"], ["Job", "Cook"]))]);
  assert.deepEqual(values(), ["10000001", "Active", "Housing"]);
  assert.equal(line()?.getAttribute("data-hover-label"), "EID: 10000001 · HR status: Active · Department: Housing");
  await draw([run(1, "Ann", "done")]);
  assert.ok(line() === null);
});

it("lets the employee ID be marked without opening the run", async () => {
  await draw([run(1, "Ann", "done", PERSON)]);
  const [eid, status] = host.querySelectorAll<HTMLElement>("[data-queue-fact-value]");
  assert.ok(eid && status);
  await act(async () => eid.click());
  assert.deepEqual(opened, []);
  window.getSelection()?.selectAllChildren(eid);
  await act(async () => status.click());
  assert.deepEqual(opened, []);
  window.getSelection()?.removeAllRanges();
  await act(async () => status.click());
  assert.deepEqual(opened, [uuid(1)]);
});

it("says a result once when a fact already states it", async () => {
  const outcome = { label: "Active", tone: "success" };
  await draw([run(1, "Ann", "done", { ...PERSON, outcome })]);
  assert.equal(host.querySelector("[data-queue-body]")?.textContent?.match(/Active/gu)?.length, 1);
  await draw([run(1, "Ann", "done", { outcome })]);
  assert.equal(host.querySelector("[data-queue-body]")?.textContent?.match(/Active/gu)?.length, 1);
});

const SENTENCE = "UCPath did not open the person page after three tries.";
const FAILED = { ...PERSON, cardLine: "Person page not opened", liveMessage: { state: "present", value: SENTENCE } };
const open = () => host.querySelector<HTMLElement>("[data-queue-open]");

it("gives a screen reader the full sentence and every fact of a card", async () => {
  await draw([run(1, "Ann", "failed", FAILED)]);
  assert.equal(host.querySelector("[data-queue-line]")?.textContent, "Sections fixture · Person page not opened");
  assert.equal(open()?.getAttribute("aria-description"), `Sections fixture · ${SENTENCE} · EID: 10000001 · HR status: Active`);
});

it("shows the full sentence and every fact in the label on keyboard focus", async () => {
  await draw([run(1, "Ann", "failed", FAILED)]);
  const button = open();
  assert.ok(button);
  const matches = button.matches.bind(button);
  Object.defineProperty(button, "matches", { value: (selector: string) => selector === ":focus-visible" || matches(selector) });
  await act(async () => button.focus());
  const label = document.querySelector(".ds-tooltip");
  for (const text of ["Ann", SENTENCE, "EID: 10000001 · HR status: Active"]) assert.ok(label?.textContent?.includes(text), text);
  await act(async () => button.blur());
  assert.ok(document.querySelector(".ds-tooltip") === null);
});
