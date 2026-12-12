import { captureWithNativeMasks, FullPageCaptureRefusedError, FullPageCaptureRestoreError } from "./capture-native-masks.js";
import { observeSecrets, prepareScrollCapture, type CaptureWindow } from "./capture-scroll.js";
import { PNG } from "pngjs";
import type { Frame, Locator, Page } from "playwright";
import type { BrowserCaptureFailure } from "../../../workflow-kit/session.js";
import { overrideNativeViewport } from "./native-viewport.js";

const CAPTURE = { width: 1280, maxWidth: 6000, sliceHeight: 1200, sliceOverlap: 120, maxSlices: 30, maxPixels: 40_000_000, paintTimeoutMs: 1000 };

export { FullPageCaptureRefusedError, FullPageCaptureRestoreError };

export class FullPageCaptureFailedError extends Error {
  constructor(readonly reason: BrowserCaptureFailure, readonly detail?: string) { super(reason); this.name = "FullPageCaptureFailedError"; }
}

interface CaptureBand { buffer: Buffer; offsetCss: number; offsetXCss: number; clipHeightCss: number }
const bandGeometryFields = ["x", "y", "width", "height", "offset", "offsetX", "contentWidth", "contentHeight"] as const;
type BandGeometry = Record<typeof bandGeometryFields[number], number>;
function bandGeometryChange(before: BandGeometry, after: BandGeometry): string | undefined {
  const changes: string[] = [];
  for (const field of bandGeometryFields) {
    const from = before[field], to = after[field];
    if (from === to) continue;
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new FullPageCaptureFailedError("unpainted-gap", `invalid-band-geometry-${field}`);
    changes.push(`${field}=${from}->${to}`);
  }
  return changes.length ? `band-geometry-changed ${changes.join(" ")}` : undefined;
}

function computeSliceOffsets(fullHeight: number, sliceHeight: number): number[] {
  const maxY = Math.max(0, fullHeight - sliceHeight);
  const step = Math.max(1, sliceHeight - CAPTURE.sliceOverlap);
  const offsets: number[] = [];
  for (let y = 0; offsets.length < CAPTURE.maxSlices; y += step) {
    const clamped = Math.min(y, maxY);
    if (offsets.at(-1) === clamped) break;
    offsets.push(clamped);
    if (clamped >= maxY) return offsets;
  }
  throw new FullPageCaptureFailedError("band-limit");
}

function stitchCaptureBands(bands: CaptureBand[]): { bytes: Uint8Array; width: number; height: number } {
  const scale = bands[0].buffer.readUInt32BE(20) / bands[0].clipHeightCss;
  const tops = bands.map(band => Math.round(band.offsetCss * scale));
  const lefts = bands.map(band => Math.round(band.offsetXCss * scale));
  const width = Math.max(...bands.map((band, i) => lefts[i] + band.buffer.readUInt32BE(16)));
  const height = Math.max(...bands.map((band, i) => tops[i] + band.buffer.readUInt32BE(20)));
  if (width * height > CAPTURE.maxPixels) throw new FullPageCaptureFailedError("pixel-limit");
  const out = new PNG({ width, height });
  for (let i = 0; i < bands.length; i++) {
    const png = PNG.sync.read(bands[i].buffer);
    PNG.bitblt(png, out, 0, 0, png.width, png.height, lefts[i], tops[i]);
  }
  return { bytes: new Uint8Array(PNG.sync.write(out)), width, height };
}

async function sizeCaptureViewport(page: Page, assertCurrent: () => void, native: Awaited<ReturnType<typeof overrideNativeViewport>> | undefined): Promise<void> {
  assertCurrent();
  const height = native === undefined ? Math.min(await page.evaluate(() => window.innerHeight), CAPTURE.sliceHeight) : CAPTURE.sliceHeight;
  if (native !== undefined) {
    assertCurrent();
    await native.resize({ width: CAPTURE.width, height });
  }
  let widest = 0;
  for (const frame of page.frames()) {
    assertCurrent();
    widest = Math.max(widest, await frame.evaluate(overflowOnly => {
      const root = document.documentElement;
      const width = Math.max(root.scrollWidth, document.body?.scrollWidth ?? 0);
      return overflowOnly && width <= root.clientWidth ? 0 : width;
    }, native !== undefined));
  }
  const width = Math.min(Math.max(CAPTURE.width, widest + 24), CAPTURE.maxWidth);
  assertCurrent();
  if (native === undefined) await page.setViewportSize({ width, height });
  else if (width > CAPTURE.width) await native.resize({ width, height });
}

type CaptureOptions = Parameters<typeof captureFullPage>[1];
type Viewport = Awaited<ReturnType<typeof overrideNativeViewport>>;

function captureSession(page: Page, options: CaptureOptions) {
  const { assertCurrent } = options;
  assertCurrent();
  const originalViewport = page.viewportSize();
  const frames: Frame[] = [];
  const state: { nativeViewport?: Viewport; failure?: { cause: unknown }; sampleBannerOwned?: true } = {};
  const assertSafe = async (): Promise<void> => {
    assertCurrent();
    await options.assertSafe();
    for (const frame of frames) {
      assertCurrent();
      const seen = await frame.evaluate(() => {
        const state = (window as CaptureWindow).__relayCaptureSecrets;
        return state === undefined || typeof state.seen !== "boolean" || !(state.observer instanceof MutationObserver) ? "unavailable" : state.seen;
      });
      if (seen === "unavailable") throw new FullPageCaptureFailedError("observer-unavailable");
      if (seen) throw new FullPageCaptureRefusedError("secret-controls-present");
    }
    assertCurrent();
  };
  return { page, options, assertCurrent, assertSafe, originalViewport, frames, state };
}

type CaptureSession = ReturnType<typeof captureSession>;

export async function captureFullPage(page: Page, options: Readonly<{
  assertCurrent: () => void;
  assertSafe: () => Promise<void>;
  sampleLabels?: readonly string[];
  mask: (frame: Frame) => Locator[];
  secretControls: string;
  afterCapture: () => Promise<void>;
  onBandRetry?: (detail: string) => void;
}>): Promise<Readonly<{ bytes: Uint8Array; width: number; height: number }>> {
  const session = captureSession(page, options);
  const { assertCurrent, assertSafe, frames, originalViewport, state } = session;
  try {
    assertCurrent();
    for (const frame of page.frames()) { assertCurrent(); frames.push(frame); await observeSecrets(frame, options.secretControls); }
    await assertSafe();
    if (originalViewport === null) state.nativeViewport = await overrideNativeViewport(page);
    await sizeCaptureViewport(page, assertCurrent, state.nativeViewport);
    assertCurrent();
    await prepareScrollCapture(page);
    const bands = await captureBands(session, CAPTURE.maxSlices, true);
    const image = stitchCaptureBands(bands);
    if ((options.sampleLabels?.length ?? 0) === 0) return image;
    return await labelCapture(session, image);
  } catch (error) { state.failure = { cause: error }; throw error; }
  finally { await restoreCaptureState(session); }
}

async function labelCapture(session: CaptureSession, image: ReturnType<typeof stitchCaptureBands>) {
  const { page, options, assertCurrent, assertSafe, state } = session;
  const { nativeViewport } = state;
  await page.evaluate(({ labels, width }) => {
    if (document.getElementById("relay-dry-run-sample-banner")) throw new Error("Sample banner identity is already in use");
    const banner = document.createElement("div");
    banner.id = "relay-dry-run-sample-banner";
    banner.textContent = labels.join("\n");
    banner.style.cssText = `position:fixed;left:0;top:0;z-index:2147483647;box-sizing:border-box;width:${width / window.devicePixelRatio}px;padding:16px;background:#fff0b3;color:#161616;font:700 18px monospace;white-space:pre-wrap;overflow-wrap:anywhere;`;
    document.documentElement.append(banner);
  }, { labels: options.sampleLabels ?? [], width: image.width });
  state.sampleBannerOwned = true;
  await assertSafe();
  assertCurrent();
  const label = page.locator("#relay-dry-run-sample-banner");
  const banner = PNG.sync.read(nativeViewport === undefined ? await label.screenshot({ type: "png" }) : await captureNativeBanner(nativeViewport, label));
  await assertSafe();
  const source = PNG.sync.read(Buffer.from(image.bytes));
  const width = Math.max(source.width, banner.width), height = source.height + banner.height;
  if (width * height > CAPTURE.maxPixels) throw new FullPageCaptureFailedError("pixel-limit");
  const labelled = new PNG({ width, height });
  labelled.data.fill(255);
  PNG.bitblt(banner, labelled, 0, 0, banner.width, banner.height, 0, 0);
  PNG.bitblt(source, labelled, 0, 0, source.width, source.height, 0, banner.height);
  return { bytes: new Uint8Array(PNG.sync.write(labelled)), width, height };

  async function captureNativeBanner(viewport: Awaited<ReturnType<typeof overrideNativeViewport>>, label: Locator): Promise<Buffer> {
    const clip = await label.boundingBox();
    if (clip === null || clip.width <= 0 || clip.height <= 0) throw new FullPageCaptureFailedError("unpainted-gap");
    assertCurrent();
    return viewport.capture(clip);
  }

}

function captureNavigation({ page, assertCurrent }: CaptureSession) {
  const scrollTo = async (left: number, top: number): Promise<void> => {
    assertCurrent();
    const moved = await page.evaluate(([left, top]) => (window as CaptureWindow).__relayCapture!.scroll(left, top), [left, top] as const);
    assertCurrent();
    if (moved) {
      const painted = await page.waitForFunction(() => new Promise<boolean>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      }), undefined, { timeout: CAPTURE.paintTimeoutMs });
      await painted.dispose();
    }
  };
  const readGeometry = async (): Promise<BandGeometry> => {
    assertCurrent();
    const geometry = await page.evaluate(() => (window as CaptureWindow).__relayCapture!.measure());
    assertCurrent();
    return geometry;
  };
  return { scrollTo, readGeometry };
}

async function planBands(session: CaptureSession, sliceBudget: number) {
  const { scrollTo, readGeometry } = captureNavigation(session);
  await scrollTo(0, 0);
  const first = await readGeometry();
  if (first.contentWidth > CAPTURE.maxWidth) throw new FullPageCaptureFailedError("horizontal-overflow");
  if (first.width <= 0 || first.height <= 0 || first.offset > 0 || first.offsetX > 0) throw new FullPageCaptureFailedError("unpainted-gap");
  const bandWidth = first.width;
  const bandHeight = Math.min(first.height, CAPTURE.sliceHeight);
  const rows = computeSliceOffsets(first.contentHeight, bandHeight);
  const columns = computeSliceOffsets(first.contentWidth, bandWidth);
  if (rows.length * columns.length > sliceBudget) throw new FullPageCaptureFailedError("band-limit");
  return { first, bandWidth, bandHeight, rows, columns, scrollTo, readGeometry };
}

type BandPlan = Awaited<ReturnType<typeof planBands>>;
type Row = { rowOffset?: number; coveredTo: number; coveredX: number; rowHeight: number };

async function captureBand(session: CaptureSession, plan: BandPlan, row: Row, leftTop: readonly [number, number]) {
  const { page, options, assertSafe, assertCurrent, state: { nativeViewport } } = session;
  const { first, bandWidth, bandHeight, scrollTo, readGeometry } = plan;
  const { rowOffset, coveredTo, coveredX } = row;
  const [left, top] = leftTop;
  await scrollTo(left, top);
  await assertSafe();
  const before = await readGeometry();
  const { x, y, width, height, offset, offsetX, contentWidth, contentHeight } = before;
  if (contentWidth !== first.contentWidth || contentHeight !== first.contentHeight) {
    throw new FullPageCaptureFailedError("unpainted-gap", "capture-content-size-changed");
  }
  const clip = { x, y, width: Math.min(width, bandWidth), height: Math.min(height, bandHeight) };
  if (clip.width <= 0 || clip.height <= 0 || (rowOffset ?? offset) !== offset || offset > coveredTo || offsetX > coveredX) {
    throw new FullPageCaptureFailedError("unpainted-gap");
  }
  assertCurrent();
  const viewport = nativeViewport;
  const buffer = viewport === undefined
    ? await page.screenshot({ type: "png", clip, mask: page.frames().flatMap(options.mask) })
    : await captureWithNativeMasks(page, options.mask, () => {
      assertCurrent();
      return viewport.capture(clip);
    });
  await assertSafe();
  const detail = bandGeometryChange(before, await readGeometry());
  return { detail, buffer, offset, offsetX, clip };
}

async function captureBands(session: CaptureSession, sliceBudget: number, mayRestart: boolean): Promise<CaptureBand[]> {
  const { assertCurrent } = session;
  const plan = await planBands(session, sliceBudget);
  const { first, rows, columns, bandHeight } = plan;
  const bands: CaptureBand[] = [];
  let coveredTo = 0;
  for (const top of rows) {
    const row: Row = { coveredTo, coveredX: 0, rowHeight: bandHeight };
    for (const left of columns) {
      const { detail, offset, offsetX, clip, buffer } = await captureBand(session, plan, row, [left, top]);
      if (detail !== undefined) {
        const remaining = sliceBudget - bands.length - 1;
        return retryBands(session, detail, remaining, mayRestart);
      }
      row.rowOffset = offset;
      row.coveredX = Math.max(row.coveredX, offsetX + clip.width);
      row.rowHeight = Math.min(row.rowHeight, clip.height);
      bands.push({ buffer, offsetCss: offset, offsetXCss: offsetX, clipHeightCss: clip.height });
    }
    if (row.coveredX < first.contentWidth) throw new FullPageCaptureFailedError("horizontal-overflow");
    const { rowOffset, rowHeight } = row;
    coveredTo = Math.max(coveredTo, (rowOffset ?? 0) + rowHeight);
  }
  if (coveredTo < first.contentHeight) {
    throw new FullPageCaptureFailedError("content-bottom-unreached", `page-capture-covered-${String(Math.floor(coveredTo))}-of-${String(first.contentHeight)}px`);
  }
  assertCurrent();
  return bands;
}

async function retryBands(session: CaptureSession, detail: string, remaining: number, mayRestart: boolean) {
  if (!mayRestart || remaining <= 0) throw new FullPageCaptureFailedError("unpainted-gap", detail);
  session.options.onBandRetry?.(detail);
  return captureBands(session, remaining, false);
}

async function disconnectObservers(frames: Frame[], restore: (action: () => Promise<unknown>) => Promise<void>) {
  for (const frame of frames) if (!frame.isDetached()) await restore(() => frame.evaluate(() => {
    (window as CaptureWindow).__relayCaptureSecrets?.observer.disconnect();
    delete (window as CaptureWindow).__relayCaptureSecrets;
  }));
}

async function restoreCaptureState(session: CaptureSession): Promise<void> {
  const { page, options, originalViewport, assertSafe, frames, state: { sampleBannerOwned, nativeViewport, failure } } = session;
  const errors: unknown[] = [];
  const restore = async (action: () => Promise<unknown>): Promise<void> => { try { await action(); } catch (error) { errors.push(error); } };
  if (sampleBannerOwned) await restore(() => page.locator("#relay-dry-run-sample-banner").evaluate(element => element.remove()));
  await restore(() => page.evaluate(() => (window as CaptureWindow).__relayCapture?.restore()));
  if (originalViewport !== null) await restore(() => page.setViewportSize(originalViewport));
  else if (nativeViewport !== undefined) await restore(nativeViewport.restore);
  for (const frame of frames) if (!frame.isDetached()) await restore(() => frame.evaluate(() => (window as CaptureWindow).__relayCaptureSecrets?.restore()));
  let afterFailure: Error | undefined;
  if (failure === undefined) {
    try { await options.afterCapture(); await assertSafe(); }
    catch (error) { afterFailure = error instanceof Error ? error : new Error("Full-page capture verification failed", { cause: error }); }
  }
  await disconnectObservers(frames, restore);
  if (errors.length) throw new FullPageCaptureRestoreError([...(failure === undefined ? [] : [failure.cause]), ...(afterFailure === undefined ? [] : [afterFailure]), ...errors]);
  if (afterFailure !== undefined) throw afterFailure;
}
