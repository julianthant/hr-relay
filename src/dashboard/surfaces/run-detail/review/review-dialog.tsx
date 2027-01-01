import { useRef, type ReactNode } from "react";
import { Dialog, DialogBody, DialogContent } from "../../../ds/ui.js";
import { ReviewEscape } from "./review-escape.js";

export function ReviewDialog({ open, onOpenChange, subject, children }: { open: boolean; onOpenChange: (open: boolean) => void; subject: string; children: ReactNode }) {
  const exitFullscreen = useRef<() => void>(undefined);
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent size="lg" onOpenAutoFocus={event => {
      event.preventDefault();
      if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true });
    }} onEscapeKeyDown={event => {
      if (!exitFullscreen.current) return;
      event.preventDefault();
      exitFullscreen.current();
    }} title="Review records"
      description={<span className="block truncate text-ui-secondary md:group-has-[[data-review-notice]]/dialog:max-w-52">{subject}</span>}
      className="[&>header]:bg-[var(--ds-dialog-bg)]! [&>header>div]:gap-0 h-[min(800px,calc(100vh-48px))] max-h-[calc(100vh-48px)]
        [&_[data-slot=select-group]]:max-h-[calc(var(--available-height)-10px)] [&_[data-slot=select-group]]:overflow-y-auto
        [&_[data-slot=select-group]]:[--ds-focus-ring-offset:-2px]
        max-md:[&:has([data-review-notice])>header>div]:opacity-0">
      <DialogBody className="flex min-w-0 flex-col overflow-visible"><ReviewEscape.Provider value={exitFullscreen}>{children}</ReviewEscape.Provider></DialogBody>
    </DialogContent>
  </Dialog>;
}
