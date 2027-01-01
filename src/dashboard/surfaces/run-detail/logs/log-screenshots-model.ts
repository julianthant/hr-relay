import type { LogScreenshot } from "./log-feed-model.js";

export type CaptureMode = "width" | "whole" | "actual";
export function captureKindLabel(kind: LogScreenshot["kind"]): string {
  return kind === "fields" ? "Filled fields" : kind === "form" ? "Full form" : kind === "person" ? "Person record" : kind === "browser" ? "Browser" : "Screenshot";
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

export const captureIdentity = ({ logId, src }: LogScreenshot): string => JSON.stringify([logId, src]);

export function captureKeys(screenshots: readonly LogScreenshot[]): readonly string[] {
  const counts = new Map<string, number>();
  return screenshots.map(shot => {
    const identity = captureIdentity(shot), occurrence = (counts.get(identity) ?? 0) + 1;
    counts.set(identity, occurrence);
    return `${identity}:${occurrence}`;
  });
}

const captureLabel = (shot: LogScreenshot): string => shot.label ?? captureKindLabel(shot.kind);

const captureTitle = (shot: LogScreenshot): string => `${shot.system ?? "Capture"} · ${captureLabel(shot)}`;

export type CaptureName = Readonly<{ moment: string; title: string; detail: string; choice: string; ordinal?: number }>;
export type CaptureNames = ReadonlyMap<readonly LogScreenshot[], readonly CaptureName[]>;

export function captureNames(groups: readonly (readonly LogScreenshot[])[]): CaptureNames {
  const names = new Map<readonly LogScreenshot[], CaptureName[]>();
  const refs = [...new Set(groups)].flatMap(shots => {
    const group: CaptureName[] = [];
    names.set(shots, group);
    const titles = Map.groupBy(shots, captureTitle);
    return shots.map((shot, index) => ({ shot, index, group, repeatedTitle: titles.get(captureTitle(shot))?.[1] !== undefined }));
  });
  for (const [time, together] of Map.groupBy(refs, ({ shot }) => shot.time)) {
    for (const [title, alike] of Map.groupBy(together, ({ shot }) => captureTitle(shot))) {
      alike.forEach(({ shot, index, group, repeatedTitle }, position) => {
        const ordinal = alike.length > 1 ? position + 1 : undefined;
        const suffix = ordinal === undefined ? "" : ` · Capture ${ordinal}`;
        const detailSuffix = repeatedTitle || ordinal !== undefined ? ` · ${time}${suffix}` : "";
        const prefix = ordinal === undefined ? "" : `Capture ${ordinal} · `;
        group[index] = {
          moment: together.length === 1 ? time : `${time}, ${title}${suffix}`,
          title: `${title}${detailSuffix}`,
          detail: `${captureLabel(shot)}${detailSuffix}`,
          choice: detailSuffix ? `${prefix}${time} · ${title}` : title,
          ...(ordinal === undefined ? {} : { ordinal }),
        };
      });
    }
  }
  return names;
}

export const submitPresentation = (screenshots: readonly LogScreenshot[]) =>
  screenshots.some(shot => shot.boundary === "before-submit" || shot.boundary === "after-submit") ? "submit" as const : undefined;
