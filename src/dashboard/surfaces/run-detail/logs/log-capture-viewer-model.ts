import { createContext, useCallback, useContext, useMemo, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { useAuthenticatedImage } from "../../shared/authenticated-image.js";
import type { LogScreenshot } from "./log-feed-model.js";
import { NEAR_VIEW } from "./log-feed-window.js";
import { captureGeometry, captureKeys, type CaptureMode, type CaptureNames } from "./log-screenshots-model.js";

function viewerKey(event: KeyboardEvent, selected: number, count: number): string | undefined {
  if (event.target instanceof HTMLSelectElement || event.altKey || event.ctrlKey || event.metaKey) return undefined;
  const key = event.key.toLowerCase();
  const inViewport = event.target instanceof Element && event.target.closest(".log-image-viewport") !== null;
  if (inViewport && (key === "arrowright" ? selected < count - 1 : key === "arrowleft" && selected > 0)) return key;
  return key === "+" || key === "=" || key === "-" || key === "r" ? key : undefined;
}

function useElementSize() {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const attach = useCallback((element: HTMLElement | null) => {
    if (element === null) return undefined;
    const update = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { size, attach };
}

export const canTakeFocus = (node: HTMLElement | null): node is HTMLElement => node !== null && node.isConnected && getComputedStyle(node).visibility === "visible";

export const CapturePreviewsWithheldContext = createContext(false);
export const CaptureReadsSuspendedContext = createContext(false);
export const CaptureNamesContext = createContext<CaptureNames | undefined>(undefined);

const LOAD_FAILED = "Could not load screenshot";

export function useCaptureImage(screenshot: LogScreenshot, near = true, withheld = false) {
  const [problem, setProblem] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const suspended = useContext(CaptureReadsSuspendedContext);
  const image = useAuthenticatedImage(near ? screenshot.src : undefined, attempt, withheld || suspended);
  const failure = problem ?? (image.failed ? LOAD_FAILED : undefined);
  const retry = () => {
    setProblem(undefined);
    setAttempt(value => value + 1);
  };
  return { failure, retry, attempt, src: image.src, fail: (reason = LOAD_FAILED) => setProblem(reason) };
}

function subscribeToWindowVisibility(changed: () => void): () => void {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}

function windowHidden(): boolean { return document.visibilityState === "hidden"; }

export function useCaptureReadsSuspended(): boolean {
  return useSyncExternalStore(subscribeToWindowVisibility, windowHidden, () => true);
}


export function useNearView(deferred: boolean) {
  const [near, setNear] = useState(!deferred);
  const watch = useCallback((element: HTMLElement | null) => {
    const region = element?.closest<HTMLElement>('[role="region"]');
    if (!element || !region) return undefined;
    const measure = () => {
      const box = element.getBoundingClientRect(), view = region.getBoundingClientRect();
      if (box.top <= view.bottom + NEAR_VIEW && box.bottom >= view.top - NEAR_VIEW) setNear(true);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const node of [region, ...region.children]) observer.observe(node);
    region.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      region.removeEventListener("scroll", measure);
    };
  }, []);
  return [near, near ? undefined : watch] as const;
}

const alternate = (index: number) => index === 0 ? 1 : 0;

export function useCaptureSelection(screenshots: readonly LogScreenshot[]) {
  const keys = useMemo(() => captureKeys(screenshots), [screenshots]);
  const [selection, setSelection] = useState<string>();
  const [partner, setPartner] = useState<string>();
  const [comparing, setCompare] = useState(false);
  const compare = comparing && keys.length > 1;
  const primary = selection === undefined ? 0 : keys.indexOf(selection);
  const paired = partner === undefined ? -1 : keys.indexOf(partner);
  const fallback = compare && paired === 0 ? 1 : 0;
  const selected = primary === -1 ? fallback : primary;
  const other = paired === -1 || paired === selected ? alternate(selected) : paired;
  const setOther = (index: number) => setPartner(keys[index]);
  const openCapture = (index: number) => {
    setSelection(keys[index]);
    setOther(alternate(index));
    setCompare(false);
  };
  const choose = (index: number) => {
    setSelection(keys[index]);
    setOther(index === other ? alternate(index) : other);
  };
  const selectPartner = (index: number) => {
    setSelection(keys[selected]);
    setOther(index);
  };
  return { screenshots, keys, selected, openCapture, choose, compare, setCompare, other, setOther: selectPartner,
    selectionMissing: primary === -1, partnerMissing: comparing && partner !== undefined && paired === -1 };
}

export function useCaptureViewer(selection: ReturnType<typeof useCaptureSelection>) {
  const { screenshots, selected, choose, compare, setCompare, other, setOther, partnerMissing } = selection;
  const [mode, setMode] = useState<CaptureMode>("width");
  const [zoom, setZoom] = useState<number>();
  const [rotation, setRotation] = useState(0);
  const main = useElementSize();
  const second = useElementSize();
  const capture = screenshots[selected];
  if (!capture) throw new Error("log-screenshot-selection-missing");
  const scale = captureGeometry(capture, main.size, { mode, zoom, rotation }).scale;
  const reset = (next: CaptureMode) => { setMode(next); setZoom(undefined); };
  const switchCapture = (index: number) => {
    choose(index);
    reset("width");
    setRotation(0);
  };
  const zoomBy = (amount: number) => setZoom(Math.max(.1, Math.min(4, Math.round((zoom ?? scale) * 100 + amount * 25) / 100)));
  const rotate = () => setRotation(value => (value + 90) % 360);
  const toggleCompare = () => {
    setCompare(!compare);
    setOther(other);
    reset("whole");
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const key = viewerKey(event, selected, screenshots.length);
    if (key === undefined) return;
    event.preventDefault();
    if (key === "arrowright") switchCapture(selected + 1);
    else if (key === "arrowleft") switchCapture(selected - 1);
    else if (key === "r") rotate();
    else zoomBy(key === "-" ? -1 : 1);
  };
  return { mode, zoom, rotation, compare, other, setOther, capture, scale, main, second, reset, switchCapture, zoomBy, rotate, toggleCompare, onKeyDown,
    partnerMissing };
}

export type CaptureViewer = ReturnType<typeof useCaptureViewer>;
