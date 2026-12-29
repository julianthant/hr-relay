import { createContext, useCallback, useContext, useRef, useState, type KeyboardEvent } from "react";
import type { LogScreenshot } from "./log-feed-model.js";
import { NEAR_VIEW } from "./log-feed-window.js";
import { captureGeometry, captureMoment, captureThumbnailName, sameSecondNames, type CaptureMode, type CaptureNames } from "./log-screenshots-model.js";

function viewerKey(event: KeyboardEvent, selected: number, count: number): string | undefined {
  if (event.altKey || event.ctrlKey || event.metaKey) return undefined;
  if (event.target instanceof Element && event.target.closest('[role="combobox"]')) return undefined;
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

export const LogsHiddenContext = createContext(false);
export const CaptureNamesContext = createContext<CaptureNames | undefined>(undefined);

export function useCaptureMoments(screenshots: readonly LogScreenshot[]): Pick<CaptureGroup, "moments" | "thumbnails"> {
  const names = useContext(CaptureNamesContext) ?? sameSecondNames(screenshots);
  return {
    moments: screenshots.map(screenshot => captureMoment(screenshot, names)),
    thumbnails: screenshots.map(screenshot => captureThumbnailName(screenshot, names)),
  };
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

export type CaptureGroup = Readonly<{
  screenshots: readonly LogScreenshot[]; keys: readonly string[]; moments: readonly string[]; thumbnails: readonly string[];
  selected: number; choose: (index: number) => void;
}>;

function useComparison({ keys, selected }: Pick<CaptureGroup, "keys" | "selected">) {
  const [comparing, setComparing] = useState(false);
  const [current, setCurrent] = useState(keys[selected]);
  const [partner, setPartner] = useState<string | undefined>(keys[selected === 0 ? 1 : 0]);
  const [replaced, setReplaced] = useState(false);
  const other = keys.findIndex(key => key === partner);
  const partnerGone = comparing && other === -1;
  if (current !== keys[selected]) {
    setCurrent(keys[selected]);
    setReplaced(!keys.includes(current));
  }
  if (keys.length > 1 && (other === -1 || other === selected)) {
    setPartner(keys[selected === 0 ? 1 : 0]);
    if (partnerGone) setReplaced(true);
  }
  const settle = () => setReplaced(false);
  const compared = keys[other];
  const offered = useRef<string | undefined>(undefined);
  const attachChoice = useCallback((node: HTMLElement | null) => { offered.current = node === null ? undefined : compared; }, [compared]);
  const compareWith = (key: string) => {
    if (offered.current !== compared) return;
    setPartner(key);
    settle();
  };
  const toggle = () => {
    setComparing(value => !value);
    settle();
  };
  return { compare: comparing && keys.length > 1, other, replaced: replaced || partnerGone, settle, attachChoice, compareWith, toggle };
}

export function useCaptureViewer({ screenshots, keys, selected, choose }: CaptureGroup) {
  const [mode, setMode] = useState<CaptureMode>("width");
  const [zoom, setZoom] = useState<number>();
  const [rotation, setRotation] = useState(0);
  const { settle, toggle, ...comparison } = useComparison({ keys, selected });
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
    settle();
  };
  const zoomBy = (amount: number) => setZoom(Math.max(.1, Math.min(4, Math.round((zoom ?? scale) * 100 + amount * 25) / 100)));
  const rotate = () => setRotation(value => (value + 90) % 360);
  const toggleCompare = () => {
    toggle();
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
  return { ...comparison, mode, zoom, rotation, capture, scale, main, second, reset, switchCapture, zoomBy, rotate, toggleCompare, onKeyDown };
}

export type CaptureViewer = ReturnType<typeof useCaptureViewer>;
