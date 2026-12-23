import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { z } from "zod";

const PLACE_KEY = "relay-assistant-button-place:";
const EDGE = 12;
const CORNER_REACH = 48;
const ARROW_STEP = 16;
const PRESS_SLACK = { mouse: 4, touch: 10 };

const ShareSchema = z.number().min(0).max(1);
const PlaceSchema = z.tuple([ShareSchema, ShareSchema]);

type Point = readonly [x: number, y: number];
type Place = z.infer<typeof PlaceSchema> | undefined;
type Launcher = HTMLElement;
type Press = Readonly<{ id: number; grip: Point; start: Point; spot: Point; room: Point }>;

const KEY_STEPS: Readonly<Record<string, Point | "corner">> = {
  ArrowLeft: [-ARROW_STEP, 0], ArrowRight: [ARROW_STEP, 0], ArrowUp: [0, -ARROW_STEP], ArrowDown: [0, ARROW_STEP], Home: "corner",
};

function readPlace(profileId: string | undefined): Place {
  if (profileId === undefined) return;
  try { return PlaceSchema.optional().parse(JSON.parse(localStorage.getItem(PLACE_KEY + profileId) ?? "null") ?? undefined); } catch { return; }
}

function savePlace(profileId: string | undefined, place: Place): void {
  if (profileId === undefined) return;
  try {
    if (place === undefined) localStorage.removeItem(PLACE_KEY + profileId);
    else localStorage.setItem(PLACE_KEY + profileId, JSON.stringify(place));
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

const roomFor = (launcher: Launcher): Point => [window.innerWidth - launcher.offsetWidth, window.innerHeight - launcher.offsetHeight];

const within = (value: number, most: number) => Math.min(Math.max(value, 0), Math.max(most, 0));

function follow(launcher: Launcher, [x, y]: Point, [roomX, roomY]: Point): void {
  const left = within(x, roomX), top = within(y, roomY);
  Object.assign(launcher.style, { left: "0", top: "0", right: "auto", bottom: "auto", translate: `${String(left)}px ${String(top)}px` });
}

function placeAt(launcher: Launcher, [x, y]: Point, cornerReach: number): Place {
  Object.assign(launcher.style, placeStyle(undefined));
  const [cornerX, cornerY] = spotOf(launcher);
  if (Math.hypot(x - cornerX, y - cornerY) <= cornerReach) return;
  const share = (at: number, room: number) => room <= 0 ? 0 : within((at - EDGE) / room, 1);
  const [roomX, roomY] = roomFor(launcher);
  return [share(x, roomX - EDGE * 2), share(y, roomY - EDGE * 2)];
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

function pressOf(event: PointerEvent<Launcher>): Press {
  const { currentTarget: launcher, pointerId: id, clientX, clientY } = event, spot = spotOf(launcher);
  return { id, grip: [clientX - spot[0], clientY - spot[1]], start: [clientX, clientY], spot, room: roomFor(launcher) };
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

function preventNativeDrag(event: MouseEvent): void {
  event.preventDefault();
}

export function createLauncherPlace(profileId: string | undefined, onHeld: (held: boolean) => void) {
  let place = readPlace(profileId), glide: Animation | undefined;
  let press: Press | undefined, dragged = false;
  const settle = (launcher: Launcher, next: Place, from: Point) => {
    if (next !== place) savePlace(profileId, next);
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
  const putBack = (event: PointerEvent<Launcher>) => { release(event, () => place); };
  return {
    style: placeStyle(place),
    onPointerDown(this: void, event: PointerEvent<Launcher>) {
      if (event.button !== 0 || !event.isPrimary) return;
      dragged = false;
      if (event.ctrlKey) return;
      press = pressOf(event);
      if (glide?.playState === "running") follow(event.currentTarget, press.spot, press.room);
      glide?.cancel();
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove(this: void, event: PointerEvent<Launcher>) {
      if (press?.id !== event.pointerId) return;
      if (event.buttons === 0) return putBack(event);
      follow(event.currentTarget, [event.clientX - press.grip[0], event.clientY - press.grip[1]], press.room);
      if (dragged || !leavesPress(event, press.start)) return;
      dragged = true;
      onHeld(true);
    },
    onPointerUp(this: void, event: PointerEvent<Launcher>) { release(event, from => dragged ? placeAt(event.currentTarget, from, CORNER_REACH) : place); },
    onPointerCancel: putBack, onLostPointerCapture: putBack, onMouseDown: preventNativeDrag,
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
