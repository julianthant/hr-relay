import { Surface as HeroSurface } from "@heroui/react";
import { forwardRef, useEffect, useEffectEvent, useRef, type HTMLAttributes, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./shadcn-collapsible.js";
import { dsElev, dsFocus, dsIcon, dsRadius, dsText } from "../theme/tokens.js";
import { useDsEnterTransition } from "./enter-transition-model.js";

export function TakeoverFrame({
  label,
  direction = "column",
  animateFrame = true,
  arrivalTarget,
  className,
  children,
}: {
  label: string;
  direction?: "column" | "row";
  animateFrame?: boolean;
  arrivalTarget?: (frame: HTMLElement) => HTMLElement | null;
  className?: string;
  children: ReactNode;
}) {
  const enter = useDsEnterTransition();
  const frame = useRef<HTMLElement>(null);
  const target = useEffectEvent((node: HTMLElement) => arrivalTarget ? arrivalTarget(node) : node);
  useEffect(() => {
    const node = frame.current;
    if (node === null) return;
    if (node.contains(document.activeElement)) return;
    target(node)?.focus({ preventScroll: true });
  }, []);
  return (
    <section
      ref={frame}
      tabIndex={-1}
      {...enter}
      aria-label={label}
      className={cn(
        "flex min-h-0 flex-1 overflow-hidden outline-none",
        direction === "row" ? "flex-row" : "flex-col",
        animateFrame && "data-[demo-enter=from]:translate-y-[calc(-1*var(--ds-travel-sm))] data-[demo-enter=from]:opacity-0 ds-motion-enter",
        className,
      )}
    >
      {children}
    </section>
  );
}

export function Well({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <HeroSurface variant="transparent"
      className={cn(
        "min-w-0 border bg-[var(--ds-recess-bg)] p-[var(--ds-space-base)]",
        "border-[color:var(--ds-recess-border)]",
        dsRadius.md,
        dsText.body,
        className,
      )}
    >
      {children}
    </HeroSurface>
  );
}

export const FloatingSurface = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  function FloatingSurface({ className, children, ...rest }, ref) {
    return (
      <HeroSurface variant="transparent"
        ref={ref}
        {...rest}
        className={cn(
          "border bg-[var(--ds-surface-overlay)]",
          "border-[color:var(--ds-border-strong)]",
          dsRadius.md,
          dsElev.mid,
          className,
        )}
      >
        {children}
      </HeroSurface>
    );
  },
);

export function Disclosure({
  summary,
  description,
  meta,
  children,
  defaultOpen,
  open,
  onOpenChange,
  variant = "default",
  className,
  contentClassName,
}: {
  summary: ReactNode;
  description?: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  variant?: "default" | "body";
  className?: string;
  contentClassName?: string;
}) {
  const bodyVariant = variant === "body";
  return <Collapsible
    defaultOpen={defaultOpen}
    open={open}
    onOpenChange={onOpenChange}
    className={cn("group", bodyVariant && "ds-disclosure-body", className)}
  >
    <CollapsibleTrigger className={cn("ds-disclosure-trigger flex w-full cursor-pointer items-center gap-[var(--ds-space-tight)] text-left", dsFocus)}>
      <ChevronRight aria-hidden className={cn(dsIcon.sm, "shrink-0 text-[color:var(--ds-fg-muted)] transition-transform group-data-[state=open]:rotate-90")} />
      {bodyVariant ? (
        <span className="ds-disclosure-body-copy min-w-0 flex-1">
          <span className="ds-disclosure-body-title">{summary}</span>
          {description && <span className="ds-disclosure-body-description">{description}</span>}
        </span>
      ) : (
        <span className="min-w-0 flex-1">{summary}</span>
      )}
      {bodyVariant && meta && <span className="ds-disclosure-body-meta">{meta}</span>}
    </CollapsibleTrigger>
    <CollapsibleContent className={contentClassName}>{children}</CollapsibleContent>
  </Collapsible>;
}
