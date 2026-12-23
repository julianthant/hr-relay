import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { z } from "zod";

const PLACE_KEY = "relay-assistant-button-place";
const EDGE = 12;
const CORNER_REACH = 48;
const ARROW_STEP = 16;
const PRESS_SLACK = { mouse: 4, touch: 10 };

const ShareSchema = z.number().min(0).max(1);
const PlaceSchema = z.tuple([ShareSchema, ShareSchema]);

type Point = readonly [x: number, y: number];
type Place = z.infer<typeof PlaceSchema> | undefined;
type Launcher = HTMLElement;

const KEY_STEPS: Readonly<Record<string, Point | "corner">> = {
  ArrowLeft: [-ARROW_STEP, 0], ArrowRight: [ARROW_STEP, 0], ArrowUp: [0, -ARROW_STEP], ArrowDown: [0, ARROW_STEP], Home: "corner",
};

function readPlace(): Place {
  try { return PlaceSchema.optional().parse(JSON.parse(localStorage.getItem(PLACE_KEY) ?? "null") ?? undefined); } catch { return; }
}

function savePlace(place: Place): void {
  try {
    if (place === undefined) localStorage.removeItem(PLACE_KEY);
    else localStorage.setItem(PLACE_KEY, JSON.stringify(place));
  } catch { return; }
}

const alongWindow = (edge: string, share: number) => `calc(${String(EDGE)}px + (${edge} - 100% - ${String(EDGE * 2)}px) * ${String(share)})`;

function placeStyle(place: Place) {
  if (place === undefined) return { left: "", top: "", right: "", bottom: "", translate: "" } satisfies CSSProperties;
  return { left: "0", top: "0", right: "auto", bottom: "auto", translate: `${alongWindow("100vw", place[0])} ${alongWindow("100dvh", place[1])}` } satisfies CSSProperties;
}

function spotOf(launcher: Launcher): Point {
  const box = launcher.getBoundingClientRect();
  return [box.left + (box.width - launcher.offsetWidth) / 2, box.top + (box.height - launcher.offsetHeight) / 2];
}

const within = (value: number, most: number) => Math.min(Math.max(value, 0), Math.max(most, 0));

function follow(launcher: Launcher, [x, y]: Point): void {
  const left = within(x, window.innerWidth - launcher.offsetWidth), top = within(y, window.innerHeight - launcher.offsetHeight);
  Object.assign(launcher.style, { left: "0", top: "0", right: "auto", bottom: "auto", translate: `${String(left)}px ${String(top)}px` });
}

function placeAt(launcher: Launcher, [x, y]: Point, cornerReach: number): Place {
  Object.assign(launcher.style, placeStyle(undefined));
  const [cornerX, cornerY] = spotOf(launcher);
  if (Math.hypot(x - cornerX, y - cornerY) <= cornerReach) return;
  const share = (at: number, room: number) => room <= 0 ? 0 : within((at - EDGE) / room, 1);
  return [share(x, window.innerWidth - launcher.offsetWidth - EDGE * 2), share(y, window.innerHeight - launcher.offsetHeight - EDGE * 2)];
}

function motionIsOff(): boolean {
  return document.documentElement.dataset.motion === "off" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function glideFrom(launcher: Launcher, [fromX, fromY]: Point): Animation | undefined {
  const [x, y] = spotOf(launcher);
  if (Math.hypot(fromX - x, fromY - y) < 1 || motionIsOff()) return;
  return launcher.animate({ translate: [`${String(fromX - x)}px ${String(fromY - y)}px`, "0px 0px"] },
    { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)", composite: "add" });
}

function leavesPress(event: PointerEvent<Launcher>, [x, y]: Point): boolean {
  const slack = event.pointerType === "touch" ? PRESS_SLACK.touch : PRESS_SLACK.mouse;
  return Math.hypot(event.clientX - x, event.clientY - y) > slack;
}

function keyStep(event: KeyboardEvent<Launcher>): Point | "corner" | undefined {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  return KEY_STEPS[event.key];
}

function placeAfterKey(launcher: Launcher, step: Point | "corner"): Place {
  if (step === "corner") return;
  const [x, y] = spotOf(launcher);
  return placeAt(launcher, [x + step[0], y + step[1]], 1);
}

export function createLauncherPlace(onHeld: (held: boolean) => void) {
  let place = readPlace(), glide: Animation | undefined;
  let press: { readonly id: number; readonly grip: Point; readonly start: Point } | undefined, dragged = false;
  const settle = (launcher: Launcher, next: Place, from: Point) => {
    if (next !== place) savePlace(next);
    place = next;
    Object.assign(launcher.style, placeStyle(next));
    glide = glideFrom(launcher, from);
  };
  const release = (event: PointerEvent<Launcher>, next: (from: Point) => Place) => {
    if (press?.id !== event.pointerId) return;
    press = undefined;
    const launcher = event.currentTarget, from = spotOf(launcher);
    settle(launcher, next(from), from);
    onHeld(false);
  };
  return {
    style: placeStyle(place),
    onPointerDown(this: void, event: PointerEvent<Launcher>) {
      if (event.button !== 0 || !event.isPrimary) return;
      const launcher = event.currentTarget, [x, y] = spotOf(launcher);
      dragged = false;
      press = { id: event.pointerId, grip: [event.clientX - x, event.clientY - y], start: [event.clientX, event.clientY] };
      if (glide?.playState === "running") follow(launcher, [x, y]);
      glide?.cancel();
      launcher.setPointerCapture(event.pointerId);
    },
    onPointerMove(this: void, event: PointerEvent<Launcher>) {
      if (press?.id !== event.pointerId) return;
      const { grip, start } = press;
      follow(event.currentTarget, [event.clientX - grip[0], event.clientY - grip[1]]);
      if (dragged || !leavesPress(event, start)) return;
      dragged = true;
      onHeld(true);
    },
    onPointerUp(this: void, event: PointerEvent<Launcher>) {
      release(event, from => dragged ? placeAt(event.currentTarget, from, CORNER_REACH) : place);
    },
    onPointerCancel(this: void, event: PointerEvent<Launcher>) { release(event, () => place); },
    onKeyDown(this: void, event: KeyboardEvent<Launcher>) {
      const step = keyStep(event);
      if (step === undefined) return;
      event.preventDefault();
      const launcher = event.currentTarget, from = spotOf(launcher);
      glide?.cancel();
      settle(launcher, placeAfterKey(launcher, step), from);
    },
    endsDrag: (event: MouseEvent) => dragged && event.detail > 0,
  };
}
