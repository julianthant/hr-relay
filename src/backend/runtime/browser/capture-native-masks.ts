import type { ElementHandle, Frame, JSHandle, Locator, Page } from "playwright";

export class FullPageCaptureRestoreError extends AggregateError {
  constructor(errors: unknown[]) { super(errors, "Full-page capture state restoration failed"); this.name = "FullPageCaptureRestoreError"; }
}

export class FullPageCaptureRefusedError extends Error {
  constructor(readonly reason: "secret-controls-present" | "page-changed", options?: ErrorOptions) {
    super(reason, options);
    this.name = "FullPageCaptureRefusedError";
  }
}

interface NativeCaptureMasks {
  intact(): boolean;
  restore(): void;
}
type AppliedMask = { frame: Frame; handle: JSHandle<NativeCaptureMasks> };

const PAINT_TIMEOUT_MS = 1000;

export async function waitForPaint(page: Page): Promise<void> {
  const painted = await page.waitForFunction(() => new Promise<boolean>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
  }), undefined, { timeout: PAINT_TIMEOUT_MS });
  await painted.dispose();
}

function installMasks(nodes: Node[]): NativeCaptureMasks {
  const hidden = [["transition-property", "none"], ["opacity", "0"]] as const;
  const entries = [...new Set(nodes)].map(element => {
    if (!(element instanceof HTMLElement || element instanceof SVGElement)) throw new Error("capture mask target has no inline style");
    const { left, top, width, height } = element.getBoundingClientRect();
    const overlay = document.createElement("div");
    overlay.style.cssText = `all:initial;position:fixed;pointer-events:none;z-index:2147483647;background:#f0f;left:${left}px;top:${top}px;width:${width}px;height:${height}px`;
    const before = hidden.map(([name, value]) => ({ name, value,
      prior: element.style.getPropertyValue(name), priority: element.style.getPropertyPriority(name) }));
    return { element, overlay, before, hadStyle: element.hasAttribute("style") };
  });
  let changed = false;
  const observer = new MutationObserver(() => { changed = true; });
  const masks = {
    intact() {
      return !changed && observer.takeRecords().length === 0 && entries.every(({ element, overlay }) =>
        element.isConnected && overlay.isConnected && getComputedStyle(element).opacity === "0");
    },
    restore() {
      observer.disconnect();
      for (const { element, overlay, before, hadStyle } of entries) {
        overlay.remove();
        for (const { name, value, prior, priority } of before.toReversed()) {
          if (element.style.getPropertyValue(name) === value && element.style.getPropertyPriority(name) === "important") {
            element.style.setProperty(name, prior, priority);
          }
        }
        if (!hadStyle && element.style.length === 0) element.removeAttribute("style");
      }
    },
  };
  try {
    for (const { element, overlay } of entries) {
      for (const [name, value] of hidden) element.style.setProperty(name, value, "important");
      document.documentElement.append(overlay);
      observer.observe(element, { attributes: true, attributeFilter: ["style"] });
    }
    return masks;
  } catch (cause) {
    masks.restore();
    throw cause;
  }
}

async function maskFrames(frames: Set<Frame>, mask: (frame: Frame) => Locator[], applied: AppliedMask[]) {
  for (const frame of frames) {
    const elements: ElementHandle<Node>[] = [];
    try {
      for (const locator of mask(frame)) elements.push(...await locator.elementHandles());
      if (elements.length === 0) continue;
      const handle = await frame.evaluateHandle(installMasks, elements);
      applied.push({ frame, handle });
    } finally { await Promise.all(elements.map(element => element.dispose())); }
  }
}

async function restoreMasks(applied: AppliedMask[], navigatedFrames: Set<Frame>) {
  const cleanup = await Promise.allSettled(applied.map(async ({ frame, handle }) => {
    try {
      if (!frame.isDetached()) await handle.evaluate(masks => masks.restore());
    } catch (error) {
      if (!navigatedFrames.has(frame) || !(error instanceof Error)
        || !/^jsHandle\.evaluate: Execution context was destroyed, most likely because of a navigation\.?$/u.test(error.message)) throw error;
    }
    finally { await handle.dispose(); }
  }));
  const errors: unknown[] = [];
  for (const result of cleanup) {
    if (result.status === "rejected") errors.push(result.reason);
  }
  return errors;
}

export async function captureWithNativeMasks(page: Page, mask: (frame: Frame) => Locator[], capture: () => Promise<Buffer>): Promise<Buffer> {
  const frames = new Set(page.frames());
  const navigatedFrames = new Set<Frame>();
  let frameSetChanged = false;
  const frameChanged = () => { frameSetChanged = true; };
  const frameNavigated = (frame: Frame) => { navigatedFrames.add(frame); frameChanged(); };
  const frameSetIsCurrent = () => {
    const current = page.frames();
    return !frameSetChanged && current.length === frames.size && current.every(frame => frames.has(frame));
  };
  const assertFrameSet = () => {
    if (!frameSetIsCurrent()) throw new FullPageCaptureRefusedError("page-changed");
  };
  const applied: AppliedMask[] = [];
  let outcome: { state: "captured"; result: Buffer } | { state: "failed"; cause: unknown };
  const assertMasked = async () => {
    for (const { handle } of applied) {
      if (!await handle.evaluate(masks => masks.intact())) throw new FullPageCaptureRefusedError("secret-controls-present");
    }
  };
  page.on("frameattached", frameChanged);
  page.on("framedetached", frameChanged);
  page.on("framenavigated", frameNavigated);
  try {
    await maskFrames(frames, mask, applied);
    if (applied.length > 0) await waitForPaint(page);
    await assertMasked();
    assertFrameSet();
    const result = await capture();
    assertFrameSet();
    await assertMasked();
    assertFrameSet();
    outcome = { state: "captured", result };
  } catch (cause) {
    outcome = { state: "failed", cause: frameSetIsCurrent() || (cause instanceof FullPageCaptureRefusedError && cause.reason === "page-changed")
      ? cause : new FullPageCaptureRefusedError("page-changed", { cause }) };
  } finally {
    page.off("frameattached", frameChanged);
    page.off("framedetached", frameChanged);
    page.off("framenavigated", frameNavigated);
  }
  const errors = await restoreMasks(applied, navigatedFrames);
  if (errors.length) throw new FullPageCaptureRestoreError([...(outcome.state === "failed" ? [outcome.cause] : []), ...errors]);
  if (outcome.state === "failed") throw outcome.cause;
  return outcome.result;
}
