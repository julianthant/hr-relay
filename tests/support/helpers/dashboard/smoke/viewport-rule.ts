import type { StateRuleContext } from "./state-rules.js";

function textMeasurements() {
  const range = document.createRange();
  const measure = (element: HTMLElement) => {
    const nodes = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "");
    if (nodes.length === 0) return undefined;
    const style = getComputedStyle(element);
    if (style.visibility === "hidden") return undefined;
    const drawn = nodes.flatMap(node => { range.selectNodeContents(node); return [...range.getClientRects()]; }).filter(rect => rect.width > 0 && rect.height > 0);
    if (drawn.length === 0) return undefined;
    const left = Math.min(...drawn.map(rect => rect.left));
    const right = Math.max(...drawn.map(rect => rect.right));
    const ink = Number.parseFloat(style.fontSize) * 0.35;
    const top = Math.min(...drawn.map(rect => (rect.top + rect.bottom) / 2 - ink));
    const bottom = Math.max(...drawn.map(rect => (rect.top + rect.bottom) / 2 + ink));
    const text = nodes.map(node => node.textContent ?? "").join("").trim();
    return { drawn, text, left, right, top, bottom };
  };
  const reachable = (element: HTMLElement, text: string) => {
    if (text === "") return false;
    const tooltipStates = ["closed", "delayed-open", "instant-open"];
    for (let holder: HTMLElement | null = element; holder !== null; holder = holder.parentElement) {
      if ((holder.getAttribute("title") ?? "").includes(text)) return true;
      const trigger = tooltipStates.includes(holder.getAttribute("data-state") ?? "") && !holder.hasAttribute("aria-expanded") && holder.getAttribute("role") !== "tab";
      if (trigger && (holder.getAttribute("aria-label") ?? "").includes(text)) return true;
      if (trigger && (holder.getAttribute("data-hover-label") ?? "").includes(text)) return true;
    }
    return false;
  };
  return { measure, reachable };
}

function frameMeasurements() {
  const clips = (value: string) => value === "hidden" || value === "clip";
  const scrolls = (value: string) => value === "auto" || value === "scroll";
  const keepChecking = (check: boolean, cut: boolean, overflow: string) => check && !cut && !scrolls(overflow);
  return (frame: HTMLElement, bounds: { left: number; top: number; bottom: number; right: number }, checkX: boolean, checkY: boolean) => {
    const style = getComputedStyle(frame);
    const box = frame.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1) return undefined;
    const left = box.left + frame.clientLeft;
    const top = box.top + frame.clientTop;
    const below = bounds.bottom > top + frame.clientHeight + 1;
    const cutX = checkX && clips(style.overflowX) && (bounds.right > left + frame.clientWidth + 1 || bounds.left < left - 1);
    const cutY = checkY && clips(style.overflowY) && (below || bounds.top < top - 1);
    return {
      cutX, cutY,
      edge: below ? "bottom" : "top",
      ellipsis: style.textOverflow === "ellipsis",
      row: scrolls(style.overflowX) && frame.tabIndex >= 0 && box.right <= window.innerWidth + 1,
      checkX: keepChecking(checkX, cutX, style.overflowX),
      checkY: keepChecking(checkY, cutY, style.overflowY),
    };
  };
}

function inspectViewport({ textTools, frameTools }: { textTools: ReturnType<typeof textMeasurements>; frameTools: ReturnType<typeof frameMeasurements> }) {
  const found: string[] = [];
  const scroller = document.scrollingElement ?? document.documentElement;
  const sideways = scroller.scrollWidth - scroller.clientWidth;
  if (sideways > 0) found.push(`the page scrolls sideways by ${String(sideways)}px`);
  const pastEdge = (ellipsed: boolean, inRow: boolean, right: number) => !ellipsed && !inRow && right > window.innerWidth + 1;
  function inspect(element: HTMLElement, bounds: NonNullable<ReturnType<typeof textTools.measure>>) {
    const { drawn, text, right } = bounds;
    const label = `"${text.slice(0, 60)}"`;
    const cuts: string[] = [];
    const checkLines = () => {
      if (!element.hasAttribute("data-one-line")) return;
      const lines = new Set(drawn.map(rect => Math.round(rect.top)));
      if (lines.size > 1) found.push(`${label} takes ${String(lines.size)} lines; it must stay on one line`);
    };
    checkLines();
    let ellipsed = false;
    let checkX = true;
    let checkY = true;
    let inRow = false;
    for (let frame: HTMLElement | null = element; frame !== null && frame !== document.body; frame = frame.parentElement) {
      if (!checkX && !checkY) break;
      const view = frameTools(frame, bounds, checkX, checkY);
      if (view === undefined) return;
      const by = frame === element ? "" : " by its container";
      if (view.cutX) {
        if (view.ellipsis && textTools.reachable(element, text)) ellipsed = true;
        else cuts.push(`${label} is cut off sideways${by}`);
      }
      if (view.cutY) cuts.push(`${label} is cut off at the ${view.edge}${by}`);
      inRow ||= view.row;
      checkX = view.checkX;
      checkY = view.checkY;
    }
    if (pastEdge(ellipsed, inRow, right)) found.push(`${label} runs ${String(Math.round(right - window.innerWidth))}px past the right edge`);
    found.push(...cuts);
  }
  for (const element of document.querySelectorAll<HTMLElement>("body *:not(script, style)")) {
    const bounds = textTools.measure(element);
    if (bounds !== undefined) inspect(element, bounds);
  }
  return found;
}

export async function fitsViewport({ page }: StateRuleContext): Promise<readonly string[]> {
  const textTools = await page.evaluateHandle(textMeasurements);
  try {
    const frameTools = await page.evaluateHandle(frameMeasurements);
    try {
      return await page.evaluate(inspectViewport, { textTools, frameTools });
    } finally {
      await frameTools.dispose();
    }
  } finally {
    await textTools.dispose();
  }
}
