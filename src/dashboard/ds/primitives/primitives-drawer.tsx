import type { ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsElev, dsIcon, dsLayer, dsText } from "../theme/tokens.js";
import { IconButton } from "./primitives-core.js";
import { Scrim } from "./primitives-overlay.js";
import { protectNestedPopupEscape, useEntered, useRegisterModal } from "./overlay-model.js";

export const Drawer = DialogPrimitive.Root;

type DsDrawerSide = "right" | "bottom";

interface DrawerContentProps {
  title: ReactNode;
  description?: ReactNode;
  side?: DsDrawerSide;
  size?: string;
  className?: string;
  children: ReactNode;
}

export function DrawerContent(props: DrawerContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DrawerSurface {...props} />
    </DialogPrimitive.Portal>
  );
}

function DrawerSurface({ title, description, side = "right", size = "480px", className, children }: DrawerContentProps) {
  const entered = useEntered();
  useRegisterModal();
  const isRight = side === "right";
  return (
    <>
      <Scrim layer={dsLayer.drawer} entered={entered} slow />
      <DialogPrimitive.Content
        style={isRight ? { width: size } : { height: size }}
        onEscapeKeyDown={protectNestedPopupEscape}
        className={cn(
          "fixed flex flex-col overflow-hidden border outline-none",
          isRight ? "inset-y-0 right-0 max-w-[94vw] border-l" : "inset-x-0 bottom-0 max-h-[90vh] border-t",
          dsLayer.drawer,
          "border-[color:var(--ds-border-strong)] bg-[var(--ds-surface-overlay)]",
          dsElev.high,
          "transition-transform duration-[var(--ds-dur-4)] ease-[var(--ds-ease-out)]",
          entered ? "translate-x-0 translate-y-0" : isRight ? "translate-x-full" : "translate-y-full",
          className,
        )}
      >
        <header className="flex shrink-0 items-start gap-[var(--ds-space-base)] border-b border-[color:var(--ds-border)] px-[var(--ds-space-cozy)] py-[var(--ds-space-base)]">
          <div className="flex min-w-0 flex-1 flex-col gap-[var(--ds-space-hair)]">
            <DialogPrimitive.Title className={cn(dsText.title, "truncate font-semibold text-[color:var(--ds-fg)]")}>
              {title}
            </DialogPrimitive.Title>
            {description && (
              <DialogPrimitive.Description className={cn(dsText.meta, "truncate text-[color:var(--ds-fg-muted)]")}>
                {description}
              </DialogPrimitive.Description>
            )}
          </div>
          <DialogPrimitive.Close asChild>
            <IconButton label="Close" title="" size="md" icon={<X aria-hidden className={dsIcon.md} />} />
          </DialogPrimitive.Close>
        </header>
        {children}
      </DialogPrimitive.Content>
    </>
  );
}
