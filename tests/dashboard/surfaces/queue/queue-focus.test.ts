// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { QueueRow } from "../../../../src/dashboard/surfaces/queue/queue-row.js";
import { GroupMemberList } from "../../../../src/dashboard/surfaces/queue/queue-members.js";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY, FIXTURE_DAY_WIRE, FIXTURE_NOW } from "../../../support/fixtures/dashboard/fixture-day.js";

const LONG = "Example, Person With A Very Long Name That Does Not Fit";
let root: Root;
let host: HTMLDivElement;
let cut = true;

beforeEach(() => {
  cut = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(100);
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(() => cut ? 300 : 100);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const state = { nowIso: FIXTURE_NOW, openWells: new Set<string>() };
const handlers = { onSelect: () => undefined, onToggleWell: () => undefined, onOpenMember: () => undefined };

function runCard() {
  const single = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "single");
  assert.ok(single);
  const surface = QueueSurfaceWireSchema.parse({ ...single, title: LONG });
  return createElement(QueueRow, { surface, state, handlers, actionsOf: () => [], workflowLabelOf: () => "Onboarding" } as never);
}

function memberList() {
  const source = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "operation" && row.memberRunIds.length === 3);
  assert.ok(source?.surfaceKind === "operation");
  const [runId] = source.memberRunIds;
  const target = { partitionDay: FIXTURE_DAY, panelKind: "member", section: "logs", runId, workflowId: "emergency-contact-member", label: "Emergency Contact", status: "done" };
  const member = { kind: "record", record: { runId: source.runId, recordId: `${"a".repeat(64)}#emergency-contact#1` }, title: LONG,
    status: "done", statusLabel: "Done", childRunIds: [runId], target };
  const surface = QueueSurfaceWireSchema.parse({ ...source, recordMembers: { runIds: [runId], members: [member] } });
  return createElement(GroupMemberList, { surface, group: { key: "group", fold: "open" }, members: [], workflowLabelOf: () => "Emergency Contact", state, handlers } as never);
}

const tooltip = () => document.querySelector('[data-slot="tooltip-content"], [role="tooltip"]')?.textContent ?? "";
async function focusTitle() {
  const button = [...host.querySelectorAll("button")].find(candidate => candidate.getAttribute("aria-label")?.includes(LONG));
  assert.ok(button);
  await act(async () => button.focus());
  assert.equal(document.activeElement === button, true);
  return button;
}

it.each([["run card", runCard], ["member", memberList]] as const)("shows the cut title of a %s in full on keyboard focus", async (_name, draw) => {
  await act(async () => root.render(draw()));
  assert.equal(tooltip(), "");
  const button = await focusTitle();
  assert.ok(tooltip().includes(LONG));
  assert.equal(button.hasAttribute("aria-describedby"), false);
  await act(async () => document.dispatchEvent(new Event("scroll")));
  assert.ok(tooltip().includes(LONG));
  await act(async () => button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(tooltip(), "");
  await act(async () => button.blur());
  await focusTitle();
  assert.ok(tooltip().includes(LONG));
  await act(async () => button.blur());
  assert.equal(tooltip(), "");
});

it.each([["run card", runCard], ["member", memberList]] as const)("shows nothing extra for a %s whose title fits", async (_name, draw) => {
  cut = false;
  await act(async () => root.render(draw()));
  await focusTitle();
  assert.equal(tooltip(), "");
});

it("hides the full title while its card is scrolled out of the list", async () => {
  let top = 10;
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(700);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() =>
    ({ x: 0, y: top, left: 0, top, right: 50, bottom: top + 20, width: 50, height: 20, toJSON: () => undefined }));
  const visibility = () => document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]")?.style.visibility;
  const scrollTo = (next: number) => act(async () => {
    top = next;
    window.dispatchEvent(new Event("scroll"));
  });
  await act(async () => root.render(runCard()));
  await focusTitle();
  await vi.waitFor(() => assert.equal(visibility(), ""));
  await scrollTo(-60);
  await vi.waitFor(() => assert.equal(visibility(), "hidden"));
  await scrollTo(10);
  await vi.waitFor(() => assert.equal(visibility(), ""));
});
