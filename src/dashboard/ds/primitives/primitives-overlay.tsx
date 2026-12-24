import type { ComponentProps, ReactNode, Ref } from "react";
import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { X } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { focusOpened } from "../../lib/opened-focus.js";
import { dsElev, dsIcon, dsLayer, dsMotion, dsText } from "../theme/tokens.js";
import { Button, IconButton } from "./primitives-core.js";
import { protectNestedPopupEscape, useEntered, useRegisterModal } from "./overlay-model.js";

export function OverlayLayerPresence() {
  useRegisterModal("layer");
  return null;
}

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;
export const DrawerTrigger = DialogPrimitive.Trigger;
export const DrawerClose = DialogPrimitive.Close;
export const PopoverClose = PopoverPrimitive.Close;

export type DsDialogSize = "sm" | "md" | "lg";

const DIALOG_SIZE: Record<DsDialogSize, string> = {
  sm: "max-w-[520px]",
  md: "max-w-[560px]",
  lg: "max-w-[880px]",
};

export function Scrim({ layer, entered, slow }: { layer: string; entered: boolean; slow?: boolean }) {
  return (
    <DialogPrimitive.Overlay
      className={cn(
        "fixed inset-0 bg-[var(--ds-surface-scrim)]",
        layer,
        dsMotion.enter,
        slow && "duration-[var(--ds-dur-4)]",
        entered ? "opacity-100" : "opacity-0",
      )}
    />
  );
}

type DialogContentProps = Pick<ComponentProps<typeof DialogPrimitive.Content>, "onOpenAutoFocus" | "onCloseAutoFocus" | "onEscapeKeyDown"> & {
  title: ReactNode;
  description?: ReactNode;
  size?: DsDialogSize;
  band?: boolean;
  className?: string;
  children: ReactNode;
};

export function DialogContent(props: DialogContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DialogSurface {...props} />
    </DialogPrimitive.Portal>
  );
}

function DialogSurface({
  title,
  description,
  size = "md",
  band,
  className,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  children,
}: DialogContentProps) {
  const entered = useEntered();
  useRegisterModal();
  return (
    <>
      <Scrim layer={dsLayer.modal} entered={entered} />
      <DialogPrimitive.Content
        data-band={band || size === "lg" || undefined}
        data-size={size}
        {...(!description ? { "aria-describedby": undefined } : {})}
        onOpenAutoFocus={onOpenAutoFocus}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={event => { protectNestedPopupEscape(event); onEscapeKeyDown?.(event); }}
        className={cn(
          "fixed left-1/2 top-1/2 w-[calc(100vw-var(--ds-space-section))] -translate-x-1/2 -translate-y-1/2",
          DIALOG_SIZE[size],
          dsLayer.modal,
          "group/dialog flex max-h-[86vh] flex-col overflow-hidden outline-none",
          "bg-[var(--ds-dialog-bg)] rounded-[var(--ds-radius-dialog)]",
          dsElev.high,
          dsMotion.enter,
          entered ? "opacity-100 scale-100" : "opacity-0 scale-[0.98]",
          className,
        )}
      >
        <header className="flex shrink-0 items-start gap-[var(--ds-space-base)] px-[var(--ds-dialog-pad)] pb-[var(--ds-dialog-header-pb)] pt-[var(--ds-dialog-pad)] group-data-[band]/dialog:border-b group-data-[band]/dialog:border-[color:var(--ds-border)] group-data-[size=lg]/dialog:h-[73px] group-data-[size=lg]/dialog:items-center group-data-[size=lg]/dialog:bg-[var(--ds-surface-2)]">
          <div className="flex min-w-0 flex-1 flex-col gap-[var(--ds-space-hair)]">
            <DialogPrimitive.Title className="text-[length:var(--ds-dialog-title-size)] font-semibold leading-[var(--ds-dialog-title-lh)] text-[color:var(--ds-fg)]">
              {title}
            </DialogPrimitive.Title>
            {description && (
              <DialogPrimitive.Description className={cn(dsText.body, "text-[color:var(--ds-fg-muted)]")}>
                {description}
              </DialogPrimitive.Description>
            )}
          </div>
          <DialogPrimitive.Close asChild>
            <IconButton label="Close" title="" size="md" variant="ghost" className="ds-dialog-close" icon={<X aria-hidden className={dsIcon.lg} />} />
          </DialogPrimitive.Close>
        </header>
        {children}
      </DialogPrimitive.Content>
    </>
  );
}

export function DialogBody({ className, children, ref }: { className?: string; children: ReactNode; ref?: Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} data-slot="dialog-body" className={cn("min-h-0 flex-1 overflow-y-auto px-[var(--ds-dialog-pad)] pt-[var(--ds-dialog-body-pt)] pb-[var(--ds-dialog-body-pb)]", className)}>
      {children}
    </div>
  );
}

export function DialogFooter({ meta, className, children }: { meta?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <footer
      data-slot="dialog-footer"
      className={cn(
        "flex shrink-0 items-center gap-[var(--ds-dialog-footer-gap)] px-[var(--ds-dialog-pad)] pb-[var(--ds-dialog-pad)] pt-[var(--ds-dialog-footer-pt)]",
        "group-data-[size=lg]/dialog:h-[57px] group-data-[size=lg]/dialog:pb-0 group-data-[band]/dialog:border-t group-data-[band]/dialog:border-[color:var(--ds-border-subtle)] group-data-[band]/dialog:bg-[var(--ds-recess-bg)] group-data-[band]/dialog:pt-[var(--ds-space-cozy)] group-data-[band]/dialog:[border-end-start-radius:inherit] group-data-[band]/dialog:[border-end-end-radius:inherit]",
        meta ? "justify-between" : "justify-end",
        className,
      )}
    >
      {meta && <span className={cn(dsText.meta, "min-w-0 flex-1 truncate text-[color:var(--ds-fg-muted)]")}>{meta}</span>}
      <span className="flex shrink-0 items-center gap-[var(--ds-dialog-footer-gap)]">{children}</span>
    </footer>
  );
}

function focusCancel(event: Event): void {
  event.preventDefault();
  focusOpened((event.currentTarget as HTMLElement).querySelector<HTMLElement>("[data-confirm-cancel]"));
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  destructive = false,
  onCloseAutoFocus,
}: Pick<DialogContentProps, "onCloseAutoFocus"> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel: ReactNode;
  onConfirm: () => void;
  destructive?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm" title={title} description={description} onCloseAutoFocus={onCloseAutoFocus} onOpenAutoFocus={focusCancel}>
        <DialogFooter>
          <DialogClose asChild>
            <Button data-confirm-cancel variant="secondary">Cancel</Button>
          </DialogClose>
          <Button variant={destructive ? "danger" : "primary"} onClick={onConfirm}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ContextMenuLabel({ children }: { children: ReactNode }) {
  return (
    <ContextMenuPrimitive.Label className={cn(dsText.caps, "px-[var(--ds-space-cozy)] py-[var(--ds-space-tight)] text-[color:var(--ds-fg-muted)]")}>
      {children}
    </ContextMenuPrimitive.Label>
  );
}
