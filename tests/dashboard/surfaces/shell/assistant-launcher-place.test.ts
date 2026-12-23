// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { assistantOpen } from "../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { AssistantLauncher } from "../../../../src/dashboard/surfaces/shell/assistant-launcher.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const SIZE = 40;
const CORNER = [1216, 736];
const PROFILE = "00000000-0000-4000-8000-0000000000a1";
const OTHER_PROFILE = "00000000-0000-4000-8000-0000000000a2";
const PLACE_KEY = `relay-assistant-button-place:${PROFILE}`;
let root: Root | undefined;
let renders = 0;
let reducedMotion = false;
const glides = vi.fn(() => ({ playState: "finished", cancel: () => undefined }));

function resizeTo(width: number, height: number) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", height);
}

function lengthOf(css: string, viewport: number): number {
  const unitSizes: Readonly<Record<string, number>> = { "px": 1, "%": SIZE / 100, "vw": viewport / 100, "dvh": viewport / 100 };
  const terms = [...css.matchAll(/(?:([+-]) )?(-?[\d.]+(?:e[+-]?\d+)?)(px|%|vw|dvh)/gu)];
  assert(terms.length > 0, `cannot read the length ${css}`);
  return terms.reduce((sum, [, sign, amount, unit = ""]) => sum + (sign === "-" ? -1 : 1) * Number(amount) * (unitSizes[unit] ?? Number.NaN), 0);
}

function drawnAt(launcher: HTMLElement): [number, number] {
  if (!launcher.style.translate) return [window.innerWidth - 24 - SIZE, window.innerHeight - 24 - SIZE];
  const [x = "", y = ""] = launcher.style.translate.split(/ (?=calc\(|-?[\d.]+px$)/u);
  return [lengthOf(x, window.innerWidth), lengthOf(y, window.innerHeight)];
}

function button(): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>("button[data-assistant-launcher]");
  assert(found);
  return found;
}

const spot = () => drawnAt(button()).map(Math.round);

async function show(profileId: string) {
  const launcher = createElement(AssistantLauncher, { key: profileId, profileId });
  const counted = createElement(Profiler, { id: "launcher", onRender: () => { renders += 1; } }, launcher);
  await act(async () => root?.render(createElement(TooltipProvider, { children: counted })));
}

async function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await show(PROFILE);
}

async function reload() {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  await mount();
}

function pointer(type: string, [x, y]: readonly [number, number], pointerType = "mouse", init: MouseEventInit = {}) {
  const buttons = type === "pointerdown" || type === "pointermove" ? 1 : 0;
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX: x, clientY: y, ...init });
  Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true }, pointerType: { value: pointerType } });
  return act(async () => { button().dispatchEvent(event); });
}

const click = (detail: number) => act(async () => { button().dispatchEvent(new MouseEvent("click", { bubbles: true, detail })); });

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { button().dispatchEvent(event); });
  return event.defaultPrevented;
}

async function drag(...path: readonly (readonly [number, number])[]) {
  const [start, ...moves] = path;
  assert(start);
  await pointer("pointerdown", start);
  for (const at of moves) await pointer("pointermove", at);
  await pointer("pointerup", moves.at(-1) ?? start);
  await click(1);
}

beforeEach(async () => {
  resizeTo(1280, 800);
  reducedMotion = false;
  vi.stubGlobal("matchMedia", () => ({ matches: reducedMotion }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(SIZE);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(SIZE);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const [x, y] = this.matches("[data-assistant-launcher]") ? drawnAt(this) : [0, 0];
    return { x, y, left: x, top: y, right: x + SIZE, bottom: y + SIZE, width: SIZE, height: SIZE, toJSON: () => ({}) };
  });
  Reflect.set(HTMLElement.prototype, "setPointerCapture", () => undefined);
  Reflect.set(HTMLElement.prototype, "animate", glides);
  glides.mockClear();
  localStorage.clear();
  assistantOpen.set(false);
  await mount();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  Reflect.deleteProperty(HTMLElement.prototype, "animate");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens on a press, also when the hand shakes by a pixel or two", async () => {
  await drag([1236, 756], [1238, 757]);
  assert.equal(assistantOpen.get(), true);
  assert.deepEqual(spot(), CORNER);
  assert.equal(localStorage.getItem(PLACE_KEY), null);
});

it("follows the pointer from the first pixel and never opens after a drag", async () => {
  await pointer("pointerdown", [1230, 750]);
  await pointer("pointermove", [1229, 749]);
  assert.deepEqual(spot(), [1215, 735]);
  await pointer("pointermove", [640, 400]);
  assert.deepEqual(spot(), [626, 386]);
  await pointer("pointerup", [640, 400]);
  await click(1);
  assert.deepEqual(spot(), [626, 386]);
  assert.equal(assistantOpen.get(), false);
  await click(0);
  assert.equal(assistantOpen.get(), true, "Enter still opens it after a drag");
});

it("stays a drag when the pointer comes back to where it started", async () => {
  await drag([1236, 756], [900, 500], [1236, 756]);
  assert.equal(assistantOpen.get(), false);
  assert.deepEqual(spot(), CORNER);
});

it("lets a finger wobble more than a mouse before it counts as a drag", async () => {
  await pointer("pointerdown", [1236, 756], "touch");
  await pointer("pointermove", [1229, 756], "touch");
  assert.equal(button().hasAttribute("data-held"), false);
  await pointer("pointermove", [1220, 756], "touch");
  assert.equal(button().hasAttribute("data-held"), true);
  await pointer("pointercancel", [1220, 756], "touch");
  assert.equal(button().hasAttribute("data-held"), false);
  assert.deepEqual(spot(), CORNER);
});

it("renders at the start and the end of a drag and not once per move", async () => {
  await pointer("pointerdown", [1236, 756]);
  await pointer("pointermove", [1200, 700]);
  assert.equal(button().hasAttribute("data-held"), true);
  const held = renders;
  for (let step = 1; step <= 60; step += 1) await pointer("pointermove", [1200 - step * 5, 700 - step * 5]);
  assert.equal(renders, held);
  assert.deepEqual(spot(), [880, 380]);
  await pointer("pointerup", [900, 400]);
});

it("ends the press where it began when a move arrives with no button down", async () => {
  await pointer("pointerdown", [1236, 756]);
  await pointer("pointermove", [900, 500]);
  assert.deepEqual(spot(), [880, 480]);
  await pointer("pointermove", [880, 480], "mouse", { buttons: 0 });
  assert.deepEqual(spot(), CORNER);
  assert.equal(button().hasAttribute("data-held"), false);
  await pointer("pointermove", [640, 400], "mouse", { buttons: 0 });
  assert.deepEqual(spot(), CORNER);
  assert.equal(localStorage.getItem(PLACE_KEY), null);
});

it("ends the press where it began when the browser takes the pointer away, and not after a normal release", async () => {
  await pointer("pointerdown", [1236, 756]);
  await pointer("pointermove", [900, 500]);
  await pointer("lostpointercapture", [900, 500]);
  assert.deepEqual(spot(), CORNER);
  assert.equal(button().hasAttribute("data-held"), false);
  await pointer("pointerdown", [1236, 756]);
  await pointer("pointermove", [900, 500]);
  await pointer("pointerup", [900, 500]);
  await pointer("lostpointercapture", [900, 500]);
  assert.deepEqual(spot(), [880, 480]);
});

it("leaves the browser no drag of its own on a mouse press", async () => {
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  await act(async () => { button().dispatchEvent(down); });
  assert.equal(down.defaultPrevented, true);
});

it("does not start a press on Ctrl+click, and that click still opens after an earlier drag", async () => {
  await drag([1236, 756], [640, 400]);
  assert.deepEqual(spot(), [620, 380]);
  await pointer("pointerdown", [640, 400], "mouse", { ctrlKey: true });
  await pointer("pointermove", [300, 200]);
  assert.deepEqual(spot(), [620, 380]);
  assert.equal(button().hasAttribute("data-held"), false);
  await click(1);
  assert.equal(assistantOpen.get(), true);
});

it("reads its size at the start of a press and not on the moves", async () => {
  const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(SIZE);
  const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(SIZE);
  await pointer("pointerdown", [1236, 756]);
  await pointer("pointermove", [1200, 700]);
  width.mockClear();
  height.mockClear();
  for (let step = 1; step <= 20; step += 1) await pointer("pointermove", [1200 - step * 5, 700 - step * 5]);
  assert.deepEqual(spot(), [1080, 580]);
  assert.equal(width.mock.calls.length + height.mock.calls.length, 0);
  await pointer("pointerup", [1100, 600]);
});

it("takes the place of the profile that is switched to", async () => {
  await drag([1236, 756], [640, 400]);
  await show(OTHER_PROFILE);
  assert.deepEqual(spot(), CORNER);
  await drag([1236, 756], [300, 200]);
  await show(PROFILE);
  assert.deepEqual(spot(), [620, 380]);
  await show(OTHER_PROFILE);
  assert.deepEqual(spot(), [280, 180]);
});

it("keeps its place after a reload and inside a smaller window", async () => {
  await drag([1236, 756], [2000, 300]);
  assert.deepEqual(spot(), [1228, 280], "let go past the edge, it rests 12px inside");
  await reload();
  assert.deepEqual(spot(), [1228, 280]);
  resizeTo(700, 500);
  assert.equal(spot()[0], 648);
  assert.ok((spot()[1] ?? 0) + SIZE <= 488);
});

it("falls back to its corner when dropped beside it, and forgets the saved place", async () => {
  await drag([1236, 756], [500, 300]);
  assert.notEqual(localStorage.getItem(PLACE_KEY), null);
  await drag([500, 300], [1210, 740]);
  assert.deepEqual(spot(), CORNER);
  assert.equal(localStorage.getItem(PLACE_KEY), null);
});

it("moves by the arrow keys, returns with Home and leaves other keys alone", async () => {
  assert.equal(button().getAttribute("aria-keyshortcuts"), "ArrowUp ArrowDown ArrowLeft ArrowRight Home");
  assert.equal(await press("ArrowLeft"), true);
  assert.deepEqual(spot(), [1200, 736]);
  await press("ArrowUp");
  assert.deepEqual(spot(), [1200, 720]);
  assert.equal(await press("ArrowUp", { altKey: true }), false);
  assert.equal(await press("Enter"), false);
  assert.deepEqual(spot(), [1200, 720]);
  await press("Home");
  assert.deepEqual(spot(), CORNER);
  assert.equal(localStorage.getItem(PLACE_KEY), null);
});

it.each([
  ["the system asks for less motion", () => { reducedMotion = true; }],
  ["animations are off in Settings", () => { document.documentElement.dataset.motion = "off"; }],
])("settles without a glide when %s", async (_, turnOff) => {
  await press("ArrowLeft");
  assert.equal(glides.mock.calls.length, 1);
  turnOff();
  await press("ArrowLeft");
  assert.equal(glides.mock.calls.length, 1);
  delete document.documentElement.dataset.motion;
});

it.each(["{", "[2,0]", "[0.5]", "\"left\""])("starts in its corner when the saved place reads %s", async saved => {
  localStorage.setItem(PLACE_KEY, saved);
  await reload();
  assert.deepEqual(spot(), CORNER);
});

it("leaves the tab order while the panel is open", async () => {
  await click(0);
  assert.equal(button().tabIndex, -1);
  assert.equal(button().getAttribute("aria-expanded"), "true");
  await click(0);
  assert.equal(button().tabIndex, 0);
});
