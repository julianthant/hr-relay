import type { Frame, Page } from "playwright";

type BandGeometry = { x: number; y: number; width: number; height: number; offset: number; offsetX: number; contentWidth: number; contentHeight: number };
type ScrollTarget = {
  mode: "window" | "element" | "iframe"; target: HTMLElement | null; targetWindow: Window;
  bestFrame: HTMLIFrameElement | null; all: HTMLElement[]; vh: number;
};
type ClipInput = Pick<ScrollTarget, "mode" | "target" | "targetWindow"> & { contentWidth: number; contentHeight: number; innerWidth: number; innerHeight: number };
interface CaptureState {
  scroll: (left: number, top: number) => boolean;
  measure: () => BandGeometry;
  restore: () => void;
}
export type CaptureWindow = Window & { __relayCapture?: CaptureState; __relayCaptureSecrets?: { choose?: () => ScrollTarget; install?: (target: ScrollTarget) => { hide(elements: Iterable<HTMLElement>): void };
  clip?: (input: ClipInput) => BandGeometry;
  measure?: (target: ScrollTarget) => BandGeometry; observer: MutationObserver; seen: boolean; restore: () => void } };

export async function observeSecrets(frame: Frame, selector: string): Promise<void> {
  await frame.evaluate(selector => {
    const controls = { painted(): boolean {
      return [...document.querySelectorAll<HTMLElement>(selector)].some(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && el.checkVisibility({ visibilityProperty: true });
      });
    } };
    const positions = [...document.querySelectorAll<HTMLElement>("*")].map(el => ({ el, x: el.scrollLeft, y: el.scrollTop }));
    const originalScroll = { x: window.scrollX, y: window.scrollY };
    const state = { restore() {
      const errors: unknown[] = [];
      for (const { el, x, y } of positions) { try { el.scrollTo({ left: x, top: y, behavior: "instant" }); } catch (error) { errors.push(error); } }
      try { window.scrollTo({ left: originalScroll.x, top: originalScroll.y, behavior: "instant" }); } catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, "Full-page capture scroll restoration failed");
    }, observer: new MutationObserver(records => {
      if (controls.painted()) state.seen = true;
      for (const record of records) {
        if (record.type === "attributes" && record.target instanceof HTMLInputElement && ((record.attributeName === "type" && record.oldValue?.toLowerCase() === "password")
          || (record.attributeName === "autocomplete" && record.oldValue !== null && ["one-time-code", "current-password", "new-password"].includes(record.oldValue)))) state.seen = true;
        for (const node of record.removedNodes) if (node instanceof Element && [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)].some(el => !document.contains(el))) state.seen = true;
      }
    }), seen: controls.painted() };
    (window as CaptureWindow).__relayCaptureSecrets = state;
    state.observer.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ["type", "autocomplete", "class", "style", "hidden", "open"] });
  }, selector);
}

function selectTarget() {
  Object.assign((window as CaptureWindow).__relayCaptureSecrets!, { choose(): ScrollTarget {
    const vw = window.innerWidth, vh = window.innerHeight;
    const viewportScroller = document.scrollingElement ?? document.documentElement;
    const winOverflow = Math.max(0, viewportScroller.scrollHeight - vh);
    const all = [...document.querySelectorAll<HTMLElement>("*")].slice(0, 25_000);
    const visibility = { visible(el: HTMLElement): boolean {
      const r = el.getBoundingClientRect();
      if (r.height < vh * 0.35 || r.width < vw * 0.3) return false;
      for (let sx = 0; sx < 3; sx++) for (let sy = 0; sy < 3; sy++) {
        const top = document.elementFromPoint(Math.min(vw - 1, Math.max(0, r.left + r.width * (0.25 + sx * 0.25))), Math.min(vh - 1, Math.max(0, r.top + r.height * (0.3 + sy * 0.2))));
        if (top && (top === el || el.contains(top))) return true;
      }
      return false;
    } };
    let bestEl: HTMLElement | null = null, bestElOverflow = 0;
    for (const el of all) {
      const overflow = el.scrollHeight - el.clientHeight;
      if (!["auto", "scroll"].includes(getComputedStyle(el).overflowY) || overflow <= bestElOverflow || !visibility.visible(el)) continue;
      bestEl = el; bestElOverflow = overflow;
    }
    let bestFrame: HTMLIFrameElement | null = null, bestFrameOverflow = 0;
    for (const frame of document.querySelectorAll("iframe")) {
      const doc = frame.contentDocument;
      if (!doc) continue;
      const scroller = doc.scrollingElement ?? doc.documentElement;
      const overflow = scroller.scrollHeight - scroller.clientHeight;
      if (overflow <= bestFrameOverflow || !visibility.visible(frame)) continue;
      bestFrame = frame; bestFrameOverflow = overflow;
    }
    const selection = { pick(): Pick<ScrollTarget, "mode" | "target" | "targetWindow"> {
      let mode: "window" | "element" | "iframe" = "window";
      let target: HTMLElement | null = null;
      let targetWindow: Window = window;
      if (bestFrame && bestFrameOverflow > winOverflow && bestFrameOverflow >= bestElOverflow) {
        mode = "iframe"; target = bestFrame; targetWindow = bestFrame.contentWindow!;
      } else if (bestEl && bestElOverflow > winOverflow) {
        mode = "element"; target = bestEl;
      }
      return { mode, target, targetWindow };
    } };
    return { ...selection.pick(), bestFrame, all, vh };
  } });
}

function installMeasurement() {
  const state = (window as CaptureWindow).__relayCaptureSecrets!;
  Object.assign(state, { measure({ mode, bestFrame, target, targetWindow }: ScrollTarget) {
    const { innerWidth, innerHeight } = window;
    const contentDocument = mode === "iframe" ? bestFrame!.contentDocument! : document;
    const scroller = contentDocument.scrollingElement ?? contentDocument.documentElement;
    const contentWidth = mode === "element" ? target!.scrollWidth : Math.max(contentDocument.documentElement.scrollWidth, contentDocument.body?.scrollWidth ?? 0);
    let contentHeight = mode === "element" ? target!.scrollHeight : scroller.scrollHeight;
    if (mode === "window" && contentHeight <= innerHeight) {
      const range = document.createRange();
      range.selectNodeContents(document.body);
      contentHeight = Math.max(1, Math.min(innerHeight, Math.ceil(range.getBoundingClientRect().bottom + window.scrollY)));
    }
    return state.clip!({ mode, target, targetWindow, contentWidth, contentHeight, innerWidth, innerHeight });
  }, clip({ mode, target, targetWindow, contentWidth, contentHeight, innerWidth, innerHeight }: ClipInput) {
    const r = target?.getBoundingClientRect();
    const clientWidth = target?.clientWidth ?? innerWidth;
    const clientHeight = target?.clientHeight ?? Math.min(innerHeight, contentHeight);
    const dpr = window.devicePixelRatio || 1;
    const left0 = (r ? r.left : 0) + (target ? target.clientLeft : 0);
    const top0 = (r ? r.top : 0) + (target ? target.clientTop : 0);
    const clientX = Math.round(left0 * dpr) / dpr;
    const clientY = Math.round(top0 * dpr) / dpr;
    const x = Math.max(0, clientX);
    const y = Math.max(0, clientY);
    const width = Math.round(Math.min(left0 + clientWidth, innerWidth) * dpr) / dpr - x;
    const height = Math.round(Math.min(top0 + clientHeight, innerHeight) * dpr) / dpr - y;
    return { x, y, width, height, contentWidth, contentHeight,
      offset: (mode === "element" ? target!.scrollTop : targetWindow.scrollY) + (y - clientY),
      offsetX: (mode === "element" ? target!.scrollLeft : targetWindow.scrollX) + (x - clientX) };
  } });
}

function installRestoration() {
  const state = (window as CaptureWindow).__relayCaptureSecrets!;
  Object.assign(state, { install(plan: ScrollTarget) {
    const { mode, target, targetWindow, all } = plan;
    const measureTarget = state.measure!;
    const scrolls = new Map<HTMLElement, { x: number; y: number }>();
    for (const el of all) if (el.scrollTop || el.scrollLeft) scrolls.set(el, { x: el.scrollLeft, y: el.scrollTop });
    if (mode === "element" && target) scrolls.set(target, { x: target.scrollLeft, y: target.scrollTop });
    const windowScroll = { x: window.scrollX, y: window.scrollY };
    const targetScroll = { x: targetWindow.scrollX, y: targetWindow.scrollY };
    const targetStyle = target?.getAttribute("style") ?? null;
    const hidden: Array<{ el: HTMLElement; display: string; priority: string }> = [];
    const overlays = { hide(elements: Iterable<HTMLElement>): void {
      for (const el of elements) {
        if (!["fixed", "sticky"].includes(el.ownerDocument.defaultView!.getComputedStyle(el).position) || el === target || (target && el.contains(target))) continue;
        hidden.push({ el, display: el.style.getPropertyValue("display"), priority: el.style.getPropertyPriority("display") });
        el.style.setProperty("display", "none", "important");
      }
    } };
    (window as CaptureWindow).__relayCapture = {
      measure() { return measureTarget(plan); },
      restore() {
        const errors: unknown[] = [];
        for (const { el, display, priority } of hidden) {
          try { if (display) el.style.setProperty("display", display, priority); else el.style.removeProperty("display"); }
          catch (error) { errors.push(error); }
        }
        try { if (target && targetStyle === null) target.removeAttribute("style"); else if (target && targetStyle !== null) target.setAttribute("style", targetStyle); }
        catch (error) { errors.push(error); }
        for (const [el, position] of scrolls) { try { el.scrollTo({ left: position.x, top: position.y, behavior: "instant" }); } catch (error) { errors.push(error); } }
        try { targetWindow.scrollTo({ left: targetScroll.x, top: targetScroll.y, behavior: "instant" }); } catch (error) { errors.push(error); }
        try { window.scrollTo({ left: windowScroll.x, top: windowScroll.y, behavior: "instant" }); } catch (error) { errors.push(error); }
        delete (window as CaptureWindow).__relayCapture;
        if (errors.length) throw new AggregateError(errors, "Full-page capture plan restoration failed");
      },
      scroll(left, top) {
        if (mode === "element") {
          const { scrollLeft, scrollTop } = target!;
          target!.scrollTo({ left, top, behavior: "instant" });
          return scrollLeft !== target!.scrollLeft || scrollTop !== target!.scrollTop;
        }
        const { scrollX, scrollY } = targetWindow;
        targetWindow.scrollTo({ left, top, behavior: "instant" });
        return scrollX !== targetWindow.scrollX || scrollY !== targetWindow.scrollY;
      },
    };
    return overlays;
  } });
}

function prepareTarget() {
  const state = (window as CaptureWindow).__relayCaptureSecrets!;
  const plan = state.choose!();
  const { target, bestFrame, mode, all, vh } = plan;
  const overlays = state.install!(plan);
  if (target) {
    target.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
    const rect = target.getBoundingClientRect();
    const availableHeight = vh - Math.max(0, rect.top);
    if (rect.height > availableHeight) {
      target.style.setProperty("box-sizing", "border-box", "important");
      target.style.setProperty("min-height", "0", "important");
      target.style.setProperty("max-height", `${availableHeight}px`, "important");
      target.style.setProperty("height", `${availableHeight}px`, "important");
    }
  }
  overlays.hide(all);
  if (bestFrame && mode === "iframe") overlays.hide(bestFrame.contentDocument!.querySelectorAll<HTMLElement>("*"));
}

export async function prepareScrollCapture(page: Page, assertCurrent: () => void): Promise<void> {
  for (const prepare of [selectTarget, installMeasurement, installRestoration, prepareTarget]) {
    assertCurrent();
    await page.evaluate(prepare);
  }
}
