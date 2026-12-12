import { useCallback, useState, type KeyboardEvent } from "react";
import type { LogScreenshot } from "./log-feed-model.js";
import { captureGeometry, type CaptureMode } from "./log-screenshots-model.js";

type ViewerKeyAction = "next" | "previous" | "zoom-in" | "zoom-out" | "rotate";

const hasModifier = (event: KeyboardEvent) => event.target instanceof HTMLSelectElement || event.altKey || event.ctrlKey || event.metaKey;
const inImageViewport = (target: EventTarget) => target instanceof Element && target.closest(".log-image-viewport") !== null;

function arrowAction(key: string, selected: number, count: number): ViewerKeyAction | undefined {
  if (key === "ArrowRight" && selected < count - 1) return "next";
  if (key === "ArrowLeft" && selected > 0) return "previous";
  return undefined;
}

function viewerKeyAction(event: KeyboardEvent, selected: number, count: number): ViewerKeyAction | undefined {
  if (hasModifier(event)) return undefined;
  if (inImageViewport(event.target)) {
    const arrow = arrowAction(event.key, selected, count);
    if (arrow !== undefined) return arrow;
  }
  if (event.key === "+" || event.key === "=") return "zoom-in";
  if (event.key === "-") return "zoom-out";
  return event.key.toLowerCase() === "r" ? "rotate" : undefined;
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

export function useCaptureViewer({ screenshots, selected, choose }: { screenshots: readonly LogScreenshot[]; selected: number; choose: (index: number) => void }) {
  const [mode, setMode] = useState<CaptureMode>("width");
  const [zoom, setZoom] = useState<number>();
  const [rotation, setRotation] = useState(0);
  const [compare, setCompare] = useState(false);
  const [other, setOther] = useState(selected === 0 ? 1 : 0);
  const main = useElementSize();
  const second = useElementSize();
  const capture = screenshots[selected];
  if (!capture) throw new Error("log-screenshot-selection-missing");
  const scale = captureGeometry(capture, main.size, mode, zoom, rotation).scale;
  const reset = (next: CaptureMode) => { setMode(next); setZoom(undefined); };
  const switchCapture = (index: number) => { choose(index); reset("width"); setRotation(0); if (index === other) setOther(index === 0 ? 1 : 0); };
  const zoomBy = (amount: number) => setZoom(Math.max(.1, Math.min(4, Math.round((zoom ?? scale) * 100 + amount * 25) / 100)));
  const rotate = () => setRotation(value => (value + 90) % 360);
  const toggleCompare = () => { setCompare(value => !value); reset("whole"); };
  const keyActions: Record<ViewerKeyAction, () => void> = { next: () => switchCapture(selected + 1), previous: () => switchCapture(selected - 1), "zoom-in": () => zoomBy(1), "zoom-out": () => zoomBy(-1), rotate };
  const onKeyDown = (event: KeyboardEvent) => {
    const action = viewerKeyAction(event, selected, screenshots.length);
    if (action === undefined) return;
    event.preventDefault();
    keyActions[action]();
  };
  return { mode, zoom, rotation, compare, other, setOther, capture, scale, main, second, reset, switchCapture, zoomBy, rotate, toggleCompare, onKeyDown };
}

export type CaptureViewer = ReturnType<typeof useCaptureViewer>;
