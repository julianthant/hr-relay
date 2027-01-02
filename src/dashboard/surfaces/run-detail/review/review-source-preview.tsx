import type { Ref } from "react";
import { ZoomIn, ZoomOut, Maximize, Minimize } from "lucide-react";
import { IconButton, Select, Skeleton } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import { LoadingRegion } from "../../shared/loading/loading.js";
import { cn } from "../../../lib/class-names.js";
import type { ReviewSourcePage } from "./review-record-model.js";
import { useSourcePreview } from "./review-source-model.js";

function sourceImage(preview: ReturnType<typeof useSourcePreview>, subject: string, fullscreen: boolean) {
  const { source, image, available, loading, zoom } = preview;
  return <div data-review-preview className="relative min-h-0 min-w-0 flex-1">
    <div ref={preview.viewport} tabIndex={0} aria-label="PDF page image" className={cn("absolute inset-0 overflow-auto px-[var(--ds-dialog-pad)] pb-3 pt-px [container-type:size]", dsFocus, "-outline-offset-2")}>
      {available ? image.src !== undefined && <img src={image.src} alt={`Source page ${source.page} of ${subject}`} loading="lazy" className={cn("block max-w-none ring-1 ring-ui-stroke", fullscreen && "mx-auto")}
        style={fullscreen ? { height: `${zoom}cqh`, width: "auto" } : { width: `${zoom}cqw`, height: "auto" }}
        onLoad={preview.imageLoaded} onError={preview.imageFailed} />
        : <p role="status" className="m-0 flex h-full items-center justify-center text-body text-ui-muted">{preview.imageError ? "Source page unavailable" : "No source page for this record"}</p>}
      {loading && <LoadingRegion label="Loading source PDF" className="absolute inset-x-[var(--ds-dialog-pad)] bottom-3 top-0"><Skeleton className="h-full w-full rounded-none" /></LoadingRegion>}
    </div>
  </div>;
}

export function ReviewSourcePreview({ recordId, subject, pages, recordPage, onPageChange, fullscreen = false, onFullscreenChange, ref }: {
  recordId: string; subject: string; pages: readonly ReviewSourcePage[]; recordPage: number;
  onPageChange?: (page: number) => void; fullscreen?: boolean; onFullscreenChange?: (fullscreen: boolean) => void;
  ref?: Ref<HTMLElement>;
}) {
  const preview = useSourcePreview(recordId, pages, recordPage);
  const { source, available, loading, zoom } = preview;
  return <section ref={ref} aria-label="Source PDF" data-review-fullscreen={fullscreen || undefined} className={cn("flex min-w-0 flex-col", fullscreen ? "min-h-0 flex-1" : "sticky top-0 h-[100cqh] self-start")}>
    <div className="flex h-11 shrink-0 items-center gap-2 pl-[var(--ds-dialog-pad)] pr-3">
      {source && <div className="min-w-0 flex-1">{pages.length > 1
        ? <Select aria-label="Source page" value={String(preview.sourceIndex)} onChange={event => preview.selectPage(Number(event.target.value), onPageChange)} className="w-44 max-w-full bg-[var(--ds-control-bg)]! hover:bg-[var(--ds-picker-bg-hover)]!">
          {pages.map((page, index) => <option key={page.page} value={index}>{page.label ?? `Page ${page.page}`}</option>)}
        </Select>
        : <span className="text-caption text-ui-muted">Page {source.page}</span>}</div>}
      <div role="toolbar" aria-label="PDF controls" className="ml-auto flex shrink-0 items-center gap-1">
        <IconButton variant="ghost" label="Zoom out" icon={<ZoomOut aria-hidden className="size-4" />} disabled={!available || loading || zoom <= 50} onClick={preview.zoomOut} />
        <IconButton variant="ghost" label="Zoom in" icon={<ZoomIn aria-hidden className="size-4" />} disabled={!available || loading || zoom >= 200} onClick={preview.zoomIn} />
        {onFullscreenChange && <IconButton variant="ghost" label={fullscreen ? "Exit full screen" : "Full screen"} icon={fullscreen ? <Minimize aria-hidden className="size-4" /> : <Maximize aria-hidden className="size-4" />} onClick={() => onFullscreenChange(!fullscreen)} />}
      </div>
    </div>
    {sourceImage(preview, subject, fullscreen)}
  </section>;
}
