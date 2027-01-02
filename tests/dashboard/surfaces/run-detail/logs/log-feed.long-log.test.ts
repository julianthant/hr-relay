// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { beforeEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { LogFeed, type LogTools } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed.js";
import type { LogEntry, LogStep } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { RunDecisionWireSchema } from "../../../../../src/models/dashboard/run-decision.js";
import { shortcutPlatforms } from "../../../../support/fixtures/dashboard/shortcut-platforms.js";
import { mountRunWiring } from "../../../../support/helpers/dashboard/run-wiring-harness.js";

const mount = mountRunWiring();
const VIEW = 700;
const LINE = 41;
const time = "10:00:00 AM";
const served = RunDecisionWireSchema.parse({ type: "correct-value", title: "Enter the EID", options: [{ id: "retry-with-value", label: "Enter EID", hint: "Start again.",
  send: { via: "start-plan" }, input: { kind: "text", label: "Employee ID", pattern: "^10\\d{6}$" } }] });

function entryOf(step: number, index: number): LogEntry {
  const id = `${step}-${index}`;
  if (index % 5 === 1) return { kind: "fields", id, title: "Job data", result: "Found",
    fields: [{ id: `${id}:0`, time, kind: "read", label: "Marker plan", value: "HR-1042 marker 09/01", mark: "new" }],
    screenshots: [{ src: `/shot/${id}`, alt: "Form", time, width: 10, height: 10, kind: "form", label: "Marker form" }] };
  if (index % 5 === 2) return { kind: "click", id, time, label: "Save marker" };
  return { kind: "note", id, time, message: `Entry ${step} ${index} marker` };
}
const longLog = (perStep: number): readonly LogStep[] => [0, 1, 2].map(step => ({ id: `step-${step}`, time, title: `Part ${step} marker`,
  entries: Array.from({ length: perStep }, (_, index) => entryOf(step, index)) }));
const notes = (step: number, count: number): LogEntry[] => Array.from({ length: count }, (_, index) => ({ kind: "note", id: `${step}-${index}`, time, message: `Entry ${step} ${index}` }));
const logWithScreenshots = (at: readonly number[], count: number): readonly LogStep[] => [{ id: "step-0", time, title: "Submit each person",
  entries: notes(0, count).map((note, index) => at.includes(index) ? { kind: "click", id: note.id, time, label: "Save",
    screenshots: [{ src: `/shot/${index}`, alt: "Form", time: String(index), width: 10, height: 10, kind: "form" }] } : note) }];

const region = () => {
  const found = document.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
  assert.ok(found);
  return found;
};
const cells = () => [...region().querySelectorAll<HTMLElement>("[data-log-block]")];
const heightOf = (cell: HTMLElement) => cell.firstChild === null ? Number.parseFloat(cell.style.height) : cell.childElementCount * LINE;
const drawnBlocks = () => cells().filter(cell => cell.firstChild !== null).length;
const drawnEntries = () => cells().reduce((count, cell) => count + cell.childElementCount, 0);
const inView = (cell: Element) => {
  const box = cell.getBoundingClientRect();
  return box.bottom > 0 && box.top < VIEW;
};

let tools: LogTools | undefined;
let jump: ((stepId: string, entryId?: string) => void) | undefined;
const feed = (steps: readonly LogStep[], initialStepId?: string) => createElement(TooltipProvider, null, createElement(LogFeed, { steps, initialStepId, onDecision: () => undefined,
  navigation: (next, shown) => {
    jump = next;
    tools = shown;
    return null;
  } }));
const scrollTo = (top: number) => act(async () => {
  region().scrollTop = top;
  region().dispatchEvent(new Event("scroll", { bubbles: true }));
});
const CONTROLS = 'button:not([disabled]), input:not([disabled]), [tabindex="0"]';
async function tab(delta: 1 | -1): Promise<string> {
  const controls = [...document.querySelectorAll<HTMLElement>(CONTROLS)];
  const next = controls[controls.findIndex(control => control === document.activeElement) + delta];
  assert.ok(next, "Tab passed the last control");
  await act(async () => next.focus());
  if (next.closest("[data-log-block]")) {
    if (!inView(next)) await scrollTo(Math.max(0, region().scrollTop + next.getBoundingClientRect().top - VIEW / 2));
    assert.ok(next === document.activeElement && inView(next), "the focus is not in view");
  }
  return next.getAttribute("aria-label")?.replace("Enlarge screenshot captured at ", "") ?? next.textContent ?? "";
}
const frames = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute("role") === "region") return new DOMRect(0, 0, 800, VIEW);
    const all = cells(), own = this.closest<HTMLElement>("[data-log-block]") ?? this.closest("section")?.querySelector<HTMLElement>("[data-log-block]") ?? null;
    const at = own === null ? all.length : all.indexOf(own);
    const top = all.slice(0, at).reduce((sum, cell) => sum + heightOf(cell), 0) - region().scrollTop;
    return new DOMRect(0, top, 800, own === null ? 0 : heightOf(own));
  });
  Reflect.set(HTMLElement.prototype, "scrollTo", function (this: HTMLElement, { top }: { top: number }) { this.scrollTop = Math.min(top, this.scrollHeight - this.clientHeight); });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => cells().reduce((sum, cell) => sum + heightOf(cell), 0) });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => VIEW });
  return () => {
    vi.restoreAllMocks();
    for (const key of ["scrollTo", "scrollHeight", "clientHeight"]) Reflect.deleteProperty(HTMLElement.prototype, key);
  };
});

it("draws only the entries near the view of three steps with 5,000 entries, and every step's heading", async () => {
  await mount(feed(longLog(1_667)));
  assert.ok(drawnEntries() > 15 && drawnEntries() < 120, `${drawnEntries()} entries drawn`);
  assert.equal(region().querySelectorAll("h3").length, 3);

  await scrollTo(60_000);
  assert.ok(drawnEntries() < 120, `${drawnEntries()} entries drawn`);
  assert.ok(cells().filter(inView).every(cell => cell.firstChild !== null), "nothing in view is blank");
});

it("counts every match of a search, draws only the shown one and moves to it", async () => {
  const steps = longLog(400);
  await mount(feed(steps));
  await act(async () => tools?.setQuery("marker"));
  const perEntry = [1, 3, 1, 1, 1];
  const total = 3 * (1 + Array.from({ length: 400 }, (_, index) => perEntry[index % 5]).reduce((sum, count) => sum + count, 0));
  assert.equal(tools?.total, total);
  assert.equal(tools?.position, 1);
  assert.ok(drawnEntries() < 120, `${drawnEntries()} entries drawn`);

  await act(async () => tools?.step(-1));
  assert.equal(tools?.position, total);
  assert.equal(tools?.total, total, "the count is the same once the other end is drawn");
  assert.ok(inView(region().querySelector('[data-log-block="2-380"]')!));
  assert.match(region().querySelector('[data-log-block="2-380"]')?.textContent ?? "", /Entry 2 399 marker/u);
  assert.ok(drawnEntries() < 120);
});

it("counts the same matches drawn and undrawn for every kind of line", async () => {
  const words = ["marker", "HR-1042", "10:00", "read result", "full form", "job data", "new", "capture", "marker form · capture 33", "09/01"];
  const counts = async (steps: readonly LogStep[]) => {
    const root = await mount(feed(steps));
    const found: number[] = [];
    for (const word of words) {
      await act(async () => tools?.setQuery(word));
      found.push(tools?.total ?? -1);
    }
    await act(async () => root.unmount());
    return found;
  };
  const quarter = longLog(60);
  const drawn = await counts(quarter);
  const long = await counts([0, 1, 2, 3].flatMap(copy => quarter.map(step => ({ ...step, id: `${copy}-${step.id}`,
    entries: step.entries.map(entry => ({ ...entry, id: `${copy}-${entry.id}` })) }))));
  assert.ok(drawn.every(count => count > 0), String(drawn));
  assert.deepEqual(long, drawn.map(count => count * 4));
});

it("cancels a pending step jump when the log feed unmounts", async () => {
  const root = await mount(feed(longLog(400)));
  const viewport = region();
  const heading = viewport.querySelectorAll("h3")[2];
  assert.equal(heading.textContent, "Part 2 marker");
  assert.ok(jump);
  const schedule = window.requestAnimationFrame.bind(window);
  const requested: number[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
    const id = schedule(callback);
    requested.push(id);
    return id;
  });
  const cancel = vi.spyOn(window, "cancelAnimationFrame");
  jump("step-2");
  assert.equal(requested.length, 1);
  const [frame] = requested;
  assert.equal(cancel.mock.calls.some(([id]) => id === frame), false);

  act(() => root.unmount());
  assert.ok(cancel.mock.calls.some(([id]) => id === frame));
  const focus = vi.spyOn(heading, "focus");
  const top = viewport.scrollTop;
  await frames();
  assert.equal(focus.mock.calls.length, 0);
  assert.equal(viewport.scrollTop, top);
});

it("goes to a linked step, a later step, an entry and the latest line", async () => {
  await mount(feed(longLog(400), "step-1"));
  const block = (id: string) => region().querySelector<HTMLElement>(`[data-log-block="${id}"]`);
  const drawnInView = (id: string) => {
    const cell = block(id);
    assert.ok(cell && inView(cell) && cell.firstChild, `${id} is not shown`);
  };
  drawnInView("1-0");
  await act(async () => jump?.("step-2"));
  await frames();
  drawnInView("2-0");
  assert.equal(document.activeElement?.textContent, "Part 2 marker");
  await act(async () => jump?.("step-0", "0-210"));
  await frames();
  drawnInView("0-200");
  assert.match(block("0-200")?.textContent ?? "", /Entry 0 210 marker/u);

  await act(async () => [...document.querySelectorAll("button")].find(button => button.textContent === "Jump to latest")?.click());
  drawnInView("2-380");
});

it("moves nothing when lines arrive or a block above is drawn, and keeps a card that scrolls away", async () => {
  const card: LogStep = { id: "ask", time, title: "Ask", entries: [{ kind: "decision", id: "card", time, decision: { title: "Enter the EID", state: "failed", served } }] };
  const steps = [card, ...longLog(400)];
  const root = await mount(feed(steps));
  const input = region().querySelector("input");
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "1001234");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  });
  await scrollTo(20_000);
  assert.equal(document.activeElement === input, true, "the card keeps the focus");
  assert.equal(input.isConnected && input.value, "1001234");

  const seen = cells().find(inView);
  assert.ok(seen);
  const top = seen.getBoundingClientRect().top;
  const tail = steps[3];
  const entries: LogEntry[] = [...tail.entries, { kind: "note", id: "late", time, message: "Late" }];
  await act(async () => root.render(feed([...steps.slice(0, 3), { ...tail, entries }])));
  assert.equal(seen.getBoundingClientRect().top, top);
  assert.ok(document.activeElement === input);

  const failure: LogEntry = { kind: "note", id: "missing-capture", time, message: "Required screenshot unavailable.",
    tone: "danger", captureFailure: "post-submit-unknown" };
  await act(async () => root.render(feed([...steps.slice(0, 3), { ...tail, entries: [...entries, failure] }])));
  const capture = region().querySelector('figure[role="status"]');
  assert.ok(capture);
  assert.equal(inView(capture), false);
  assert.match(capture.textContent ?? "", /Write outcome unknown/u);
  assert.ok(document.activeElement === input);
});

it("names the entries of every block that is not drawn, in order and without a missing one", async () => {
  await mount(feed(longLog(400)));
  await scrollTo(8_000);
  for (const section of region().querySelectorAll("section")) {
    const blocks = [...section.querySelectorAll<HTMLElement>("[data-log-block]")];
    assert.equal(blocks.length, 20);
    blocks.forEach((cell, index) => {
      const drawn = cell.firstChild !== null;
      assert.equal(cell.childElementCount, drawn ? 20 : 0);
      assert.equal(cell.getAttribute("role"), drawn ? null : "group");
      assert.equal(cell.getAttribute("aria-label"), drawn ? null : `Entries ${index * 20 + 1} to ${index * 20 + 20} of 400`);
    });
  }
});

it("goes to the last and the first entry with End and Home, but leaves those keys to a field", async () => {
  const card: LogStep = { id: "ask", time, title: "Ask", entries: [{ kind: "decision", id: "card", time, decision: { title: "Enter the EID", state: "failed", served } }] };
  await mount(feed([...longLog(400), card]));
  await scrollTo(9_000);
  const press = async (key: string, target: Element = region()) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  assert.equal(await press("End"), true);
  assert.equal(region().scrollTop, region().scrollHeight - VIEW);
  assert.ok(cells().filter(inView).every(cell => cell.firstChild !== null), "nothing in view is blank");
  const input = region().querySelector("input");
  assert.ok(input);
  assert.equal(await press("Home", input), false);
  assert.equal(region().scrollTop, region().scrollHeight - VIEW);
  assert.equal(await press("Home"), true);
  assert.equal(region().scrollTop, 0);
  assert.match(cells()[0].textContent ?? "", /Entry 0 0 marker/u);
});

it("copies the whole log, drawn or not", async () => {
  const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await mount(feed(longLog(400)));
  await act(async () => tools?.copy());
  Reflect.deleteProperty(navigator, "clipboard");
  const [[text]] = writeText.mock.calls;
  assert.deepEqual([...text.matchAll(/Entry (\d) (\d+) marker/gu)].map(([, step, index]) => `${step}-${index}`),
    longLog(400).flatMap(step => step.entries.flatMap(entry => entry.kind === "note" ? [entry.id] : [])));
  assert.equal(text.match(/Save marker/gu)?.length, 240);
  assert.equal(tools?.copyState, "copied");
});

it("reaches every screenshot of a long log with Tab and Shift+Tab, in order, and then leaves the log", async () => {
  const at = [5, 700, 703, 1_400, 3_990];
  await mount(createElement("div", null, feed(logWithScreenshots(at, 4_000)), createElement("button", null, "After the log")));
  await scrollTo(100_000);
  await act(async () => region().focus());
  const walk = async (delta: 1 | -1) => {
    const reached: string[] = [];
    for (let stop = 0; stop <= at.length; stop++) {
      reached.push(await tab(delta));
      assert.ok(drawnBlocks() <= 8, `${drawnBlocks()} blocks drawn at ${reached.join()}`);
    }
    return reached;
  };
  assert.deepEqual(await walk(1), [...at.map(String), "After the log"]);
  assert.deepEqual(await walk(-1), [...at.map(String).reverse(), "Run logs"]);
});

it.each([
  ["near the top", 3],
  ["behind 400 entries", 400],
])("opens at a linked step %s and stays there when the blocks above it are drawn", async (_place, before) => {
  const titles = ["Sign in", "Look up", "Fill in"];
  const steps = [before, 2, 600].map((count, index): LogStep => ({ id: `step-${index}`, time, title: titles[index], entries: notes(index, count) }));
  await mount(feed(steps, "step-1"));
  const top = () => region().querySelector('[data-log-block="1-0"]')?.getBoundingClientRect().top;
  assert.equal(top(), 0);
  await scrollTo(region().scrollTop);
  await frames();
  assert.equal(top(), 0);
  assert.ok(region().scrollTop > 0);
});

it.each(shortcutPlatforms)("jumps to log edges with the primary modifier on $platform", async ({ platform, modifier }) => {
  const system = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  try {
    await mount(feed(longLog(400)));
    const press = async (key: string, altKey = false, modifierAltGraph = false) => {
      const event = new KeyboardEvent("keydown", { key, ...modifier, altKey, modifierAltGraph, bubbles: true, cancelable: true });
      await act(async () => { region().dispatchEvent(event); });
      return event.defaultPrevented;
    };
    if (platform === "Win32") {
      assert.equal(await press("ArrowDown", true), false);
      assert.equal(await press("ArrowDown", false, true), false);
    }
    assert.equal(await press("ArrowDown"), true);
    assert.equal(region().scrollTop, region().scrollHeight - VIEW);
    assert.equal(await press("ArrowUp"), true);
    assert.equal(region().scrollTop, 0);
  } finally {
    system.mockRestore();
  }
});
