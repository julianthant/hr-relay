import { useRef, type ReactNode } from "react";
import { Dialog, DialogBody, DialogContent } from "../../../ds/ui.js";
import { ReviewEscape } from "./review-escape.js";

export function ReviewDialog({ open, onOpenChange, subject, children }: { open: boolean; onOpenChange: (open: boolean) => void; subject: string; children: ReactNode }) {
  const exitFullscreen = useRef<() => void>(undefined);
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent size="lg" onOpenAutoFocus={event => {
      event.preventDefault();
      if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true });
    }} onEscapeKeyDown={event => { if (exitFullscreen.current) { event.preventDefault(); exitFullscreen.current(); } }} title="Review records" description={<span className="text-ui-secondary">{subject}</span>}
      className="[&>header]:bg-[var(--ds-dialog-bg)]! [&>header>div]:gap-0 h-[min(800px,calc(100vh-48px))] max-h-[calc(100vh-48px)]
        max-md:[&:has([data-review-notice])>header>div]:opacity-0 md:[&:has([data-review-notice])>header>div>p]:max-w-52 [&>header>div>p]:truncate">
      <DialogBody className="flex min-w-0 flex-col overflow-hidden"><ReviewEscape.Provider value={exitFullscreen}>{children}</ReviewEscape.Provider></DialogBody>
    </DialogContent>
  </Dialog>;
}
