import { ZoomIn, ZoomOut, Maximize, Minimize } from "lucide-react";
import { IconButton, Select, Skeleton } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import { LoadingRegion } from "../../shared/loading/loading.js";
import { cn } from "../../../lib/class-names.js";
import type { ReviewSourcePage } from "./review-record-model.js";
import { useSourcePreview } from "./review-source-model.js";

function sourceImage(preview: ReturnType<typeof useSourcePreview>, subject: string, fullscreen: boolean) {
  const { source, image, available, loading, zoom } = preview;
  return <div data-review-preview className={cn("relative min-w-0", fullscreen && "min-h-0 flex-1")} style={fullscreen ? undefined : { aspectRatio: preview.aspectRatio }}>
    <div ref={preview.viewport} tabIndex={0} aria-label="PDF page image" className={cn("absolute inset-0 overflow-auto rounded-sm border border-ui-stroke", dsFocus)}>
      {available ? image.src !== undefined && <img src={image.src} alt={`Source page ${source.page} of ${subject}`} loading="lazy" className="mx-auto block max-w-none"
        style={fullscreen ? { height: `${zoom}%`, width: "auto" } : { width: `${zoom}%`, height: "auto" }}
        onLoad={event => preview.imageLoaded(event.currentTarget)} onError={preview.imageFailed} />
        : <p role="status" className="m-0 p-3 text-body text-ui-muted">{preview.imageError ? "Source page unavailable" : "No source page for this record"}</p>}
      {loading && <LoadingRegion label="Loading source PDF" className="absolute inset-0"><Skeleton className="h-full w-full rounded-none" /></LoadingRegion>}
    </div>
  </div>;
}

export function ReviewSourcePreview({ recordId, subject, pages, recordPage, onPageChange, fullscreen = false, onFullscreenChange }: {
  recordId: string; subject: string; pages: readonly ReviewSourcePage[]; recordPage: number;
  onPageChange?: (page: number) => void; fullscreen?: boolean; onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const preview = useSourcePreview(recordId, pages, recordPage);
  const { source, available, loading, zoom } = preview;
  return <section aria-label="Source PDF" data-review-fullscreen={fullscreen || undefined} className={cn("min-w-0 bg-ui-table p-3", fullscreen ? "flex min-h-0 flex-1 flex-col" : "border-r border-ui-stroke")}>
    <div className="mb-2 flex flex-wrap items-center gap-2">
      {source && <div className="min-w-0 flex-1">{pages.length > 1
        ? <Select aria-label="Source page" value={String(preview.sourceIndex)} onChange={event => preview.selectPage(Number(event.target.value), onPageChange)} className="w-44 max-w-full">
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
