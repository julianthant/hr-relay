import type { ComponentProps, ReactNode } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { X } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsIcon, dsLayer, dsMotion, dsText } from "../theme/tokens.js";
import { IconButton } from "./primitives-core.js";
import { FloatingSurface } from "./primitives-surface.js";
import { useEntered, useRegisterModal } from "./overlay-model.js";

export const TooltipProvider = TooltipPrimitive.Provider;

export function Tooltip({
  content,
  side = "top",
  align,
  collisionBoundary,
  open,
  shortcut,
  variant,
  children,
}: {
  content: ReactNode;
  variant?: "card" | "wrap";
  shortcut?: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  collisionBoundary?: Element | null;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <TooltipPrimitive.Root {...(open === undefined ? {} : { open })}>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          {...(align === undefined ? {} : { align })}
          sideOffset={8}
          collisionBoundary={collisionBoundary}
          collisionPadding={8}
          hideWhenDetached={open === true}
          className={cn("ds-tooltip", variant === "card" && "ds-tooltip--card", variant === "wrap" && "ds-tooltip--wrap", dsLayer.tooltip)}
        >
          {content}{shortcut && <kbd className="ds-tooltip-key">{shortcut}</kbd>}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;

type DsPopoverWidth = "sm" | "md" | "lg";

const POPOVER_WIDTH: Record<DsPopoverWidth, string> = {
  sm: "w-[var(--ds-w-popover-sm)]",
  md: "w-[var(--ds-w-popover-md)]",
  lg: "w-[var(--ds-w-popover-lg)]",
};

const POPOVER_ORIGIN = "origin-[var(--radix-popover-content-transform-origin)]";

type PopoverContentProps = Pick<ComponentProps<typeof PopoverPrimitive.Content>, "side" | "align" | "sideOffset" | "onOpenAutoFocus" | "onCloseAutoFocus" | "onEscapeKeyDown" | "onBlur"> & {
  id?: string;
  title: string;
  description?: ReactNode;
  width?: DsPopoverWidth;
  hideTitle?: boolean;
  hideClose?: boolean;
  className?: string;
  children: ReactNode;
};

export function PopoverContent(props: PopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverSurface {...props} />
    </PopoverPrimitive.Portal>
  );
}

function PopoverHeader({ title, description, hideClose }: Pick<PopoverContentProps, "title" | "description" | "hideClose">) {
  return (
    <header className={cn("flex items-start gap-[var(--ds-space-base)] border-b px-[10px] py-[6px]", "border-[color:var(--ds-border-subtle)]")}>
      <div className="min-w-0 flex-1">
        <p className={cn(dsText.ui, "truncate font-semibold text-[color:var(--ds-fg)]")}>{title}</p>
        {description && <p className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{description}</p>}
      </div>
      {!hideClose && (
        <PopoverPrimitive.Close asChild>
          <IconButton label="Close" size="sm" icon={<X aria-hidden className={dsIcon.md} />} />
        </PopoverPrimitive.Close>
      )}
    </header>
  );
}

function PopoverSurface({
  id,
  title,
  description,
  side = "bottom",
  align = "start",
  width = "md",
  hideTitle,
  hideClose,
  className,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onBlur,
  sideOffset = 6,
  children,
}: PopoverContentProps) {
  const entered = useEntered();
  useRegisterModal("layer");
  return (
    <PopoverPrimitive.Content asChild side={side} align={align} sideOffset={sideOffset} collisionPadding={8} aria-label={title}
      onOpenAutoFocus={onOpenAutoFocus} onCloseAutoFocus={onCloseAutoFocus} onEscapeKeyDown={onEscapeKeyDown} onBlur={onBlur}>
      <FloatingSurface
        id={id}
        className={cn(
          POPOVER_WIDTH[width],
          "ds-menu-surface max-w-[calc(100vw-var(--ds-space-section))]",
          dsLayer.menu,
          dsMotion.enter,
          POPOVER_ORIGIN,
          entered ? "opacity-100 scale-100" : "opacity-0 scale-[0.97]",
          className,
        )}
      >
        {!hideTitle && <PopoverHeader title={title} description={description} hideClose={hideClose} />}
        <div className={cn(dsText.body, "text-[color:var(--ds-fg-secondary)]")}>{children}</div>
      </FloatingSurface>
    </PopoverPrimitive.Content>
  );
}
