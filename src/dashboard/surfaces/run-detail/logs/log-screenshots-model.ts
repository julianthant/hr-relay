import type { LogScreenshot } from "./log-feed-model.js";

export const captureIdentity = ({ logId, src }: LogScreenshot): string => JSON.stringify([logId, src]);

export function captureKeys(screenshots: readonly LogScreenshot[]): readonly string[] {
  const counts = new Map<string, number>();
  return screenshots.map(screenshot => {
    const identity = captureIdentity(screenshot), occurrence = counts.get(identity) ?? 0;
    counts.set(identity, occurrence + 1);
    return `${identity}-${occurrence}`;
  });
}

export type CaptureMode = "width" | "whole" | "actual";
export function captureKindLabel(kind: LogScreenshot["kind"]): string {
  return kind === "fields" ? "Filled fields" : kind === "form" ? "Full form" : kind === "person" ? "Person record" : kind === "browser" ? "Browser" : "Screenshot";
}

export type CaptureNames = ReadonlyMap<LogScreenshot, string>;

const captureDetail = ({ system, label, kind }: LogScreenshot): string => [system, label ?? captureKindLabel(kind)].filter(Boolean).join(" ");

export function sameSecondNames(screenshots: readonly LogScreenshot[]): CaptureNames {
  const names = new Map<LogScreenshot, string>();
  for (const together of Map.groupBy(new Set(screenshots), ({ time }) => time).values()) {
    if (together.length === 1) continue;
    for (const [detail, alike] of Map.groupBy(together, captureDetail)) {
      alike.forEach((screenshot, index) => names.set(screenshot, alike.length === 1 ? detail : `${detail} ${index + 1} of ${alike.length}`));
    }
  }
  return names;
}

export function captureMoment(screenshot: LogScreenshot, names: CaptureNames): string {
  const name = names.get(screenshot);
  return name === undefined ? screenshot.time : `${screenshot.time}, ${name}`;
}

export function captureThumbnailName(screenshot: LogScreenshot, names: CaptureNames): string {
  const name = names.get(screenshot) ?? captureDetail(screenshot);
  return `${screenshot.system === undefined ? "Capture " : ""}${name}, captured at ${screenshot.time}`;
}

export function comparisonName(screenshots: readonly LogScreenshot[], index: number): string {
  const { system, label } = screenshots[index];
  const repeated = screenshots.some((other, at) => at !== index && other.system === system && other.label === label);
  return [system ?? "Capture", label, (label === undefined || repeated) && index + 1].filter(Boolean).join(" · ");
}

type CaptureView = Readonly<{ mode: CaptureMode; zoom: number | undefined; rotation: number }>;

export function captureGeometry(
  capture: Pick<LogScreenshot, "width" | "height">, viewport: { width: number; height: number }, { mode, zoom, rotation }: CaptureView,
) {
  if (![capture.width, capture.height].every(value => Number.isFinite(value) && value > 0)) throw new Error("log-screenshot-invalid-dimensions");
  const turned = rotation % 180 !== 0;
  const width = turned ? capture.height : capture.width;
  const height = turned ? capture.width : capture.height;
  const availableWidth = Math.max(1, viewport.width - 32);
  const availableHeight = Math.max(1, viewport.height - 32);
  const scale = zoom ?? (mode === "actual" ? 1 : mode === "whole" ? Math.min(availableWidth / width, availableHeight / height) : availableWidth / width);
  return { scale, width: width * scale, height: height * scale, imageWidth: capture.width * scale, imageHeight: capture.height * scale };
}
export function captureLoadProblem(capture: LogScreenshot, actual: { width: number; height: number }): string | undefined {
  return actual.width === capture.width && actual.height === capture.height ? undefined : `Screenshot dimensions differ: expected ${capture.width} × ${capture.height}, received ${actual.width} × ${actual.height}.`;
}

export async function captureSourceDimensions(src: string): Promise<{ width: number; height: number }> {
  const image = new Image();
  image.src = src;
  await image.decode();
  return { width: image.naturalWidth, height: image.naturalHeight };
}

export const FULL_FORM_HINT = "Full form · open to scroll";

export const submitPresentation = (screenshots: readonly LogScreenshot[]) =>
  screenshots.some(shot => shot.boundary === "before-submit" || shot.boundary === "after-submit") ? "submit" as const : undefined;
