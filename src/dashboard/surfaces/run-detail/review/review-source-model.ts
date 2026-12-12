import { useRef, useState } from "react";
import { useViewState } from "../../../app/navigation/view-route-model.js";
import { useAuthenticatedImage } from "../../shared/authenticated-image.js";
import type { ReviewSourcePage } from "./review-record-model.js";

export function useSourcePreview({ recordId, pages, recordPage }: { recordId: string; pages: readonly ReviewSourcePage[]; recordPage: number }) {
  const [reviewPages, setReviewPages] = useViewState("reviewPages", {});
  const sourceIndex = reviewPages[recordId] ?? Math.max(0, pages.findIndex(page => page.page === recordPage));
  const [zoom, setZoom] = useState(100);
  const [aspectRatio, setAspectRatio] = useState(612 / 792);
  const [failedImage, setFailedImage] = useState<string>();
  const [loadedImage, setLoadedImage] = useState<string>();
  const viewport = useRef<HTMLDivElement>(null);
  const source = pages[sourceIndex];
  const image = useAuthenticatedImage(source?.imageUrl ?? "");
  const imageError = source !== undefined && (failedImage === source.imageUrl || image.failed);
  const available = Boolean(source && !imageError);
  const loading = available && (image.src === undefined || loadedImage !== source.imageUrl);
  const fitPage = () => { setZoom(100); viewport.current?.scrollTo({ left: 0, top: 0 }); };
  return {
    source, sourceIndex, image, imageError, available, loading, zoom, aspectRatio, viewport,
    selectPage: (index: number, notify?: (page: number) => void) => { setReviewPages(current => ({ ...current, [recordId]: index })); notify?.(pages[index].page); setFailedImage(undefined); fitPage(); },
    zoomOut: () => setZoom(Math.max(50, zoom - 25)),
    zoomIn: () => setZoom(Math.min(200, zoom + 25)),
    imageLoaded: (element: HTMLImageElement) => { setAspectRatio(element.naturalWidth / element.naturalHeight); setLoadedImage(source.imageUrl); },
    imageFailed: () => setFailedImage(source.imageUrl),
  };
}

export type SourcePreview = ReturnType<typeof useSourcePreview>;
