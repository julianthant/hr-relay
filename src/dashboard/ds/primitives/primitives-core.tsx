import {
  createContext,
  forwardRef,
  useContext,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { Root as RadixVisuallyHidden } from "@radix-ui/react-visually-hidden";
import { type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { ShadcnButton } from "./shadcn-button.js";
import { buttonVariants, iconButtonVariants } from "./primitives-button-variants.js";
import { dsIcon, dsLayer } from "../theme/tokens.js";
import { closeOnAnyKey, isCutOff } from "./overlay-model.js";

const spinner = <Loader2 aria-hidden className={cn(dsIcon.md, "animate-spin motion-reduce:animate-none")} />;
const InTooltipProvider = createContext(false);

export function TooltipProvider({ children }: { children?: ReactNode }) {
  if (useContext(InTooltipProvider)) return <>{children}</>;
  return (
    <InTooltipProvider.Provider value>
      <TooltipPrimitive.Provider delayDuration={500} skipDelayDuration={300} disableHoverableContent>{children}</TooltipPrimitive.Provider>
    </InTooltipProvider.Provider>
  );
}

interface TooltipProps {
  content?: ReactNode;
  variant?: "card" | "wrap" | "breadcrumb";
  shortcut?: ReactNode;
  side?: "bottom" | "right";
  sideOffset?: number;
  align?: "start" | "center" | "end";
  collisionBoundary?: Element | null;
  open?: boolean;
  whenCut?: boolean;
  children: ReactNode;
}

export function Tooltip(props: TooltipProps) {
  return props.content === undefined || props.content === "" ? <>{props.children}</> : <HoverLabel {...props} />;
}

function HoverLabel({ content, side = "bottom", sideOffset = 8, align, collisionBoundary, open, whenCut = false, shortcut, variant, children }: TooltipProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState(false);
  const forced = open !== undefined;
  if (forced && shown) setShown(false);
  const refuse = (event: { preventDefault: () => void }) => {
    if (forced || (whenCut && !isCutOff(trigger.current))) event.preventDefault();
  };
  return (
    <TooltipProvider>
      <TooltipPrimitive.Root open={open ?? shown} onOpenChange={next => { if (!forced) setShown(next); }}>
        <TooltipPrimitive.Trigger ref={trigger} asChild data-hover-label={typeof content === "string" ? content : undefined}
          onPointerMove={refuse} onFocus={event => { if (!event.target.matches(":focus-visible:not([data-opened-focus])")) event.preventDefault(); else refuse(event); }}>
          {children}
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            ref={closeOnAnyKey}
            side={variant === "breadcrumb" ? "top" : side}
            {...(align === undefined ? {} : { align })}
            sideOffset={sideOffset}
            collisionBoundary={collisionBoundary}
            collisionPadding={8}
            hideWhenDetached={open === true}
            className={cn("ds-tooltip", variant && `ds-tooltip--${variant}`, dsLayer.tooltip)}
          >
            {content}{shortcut && <kbd className="ds-tooltip-key">{shortcut}</kbd>}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipProvider>
  );
}

export type DsButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;

export interface DsButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "color">,
    VariantProps<typeof buttonVariants> {
  icon?: ReactNode;
  iconAfter?: ReactNode;
  loading?: boolean;
}

function useLoadingButton(loading: boolean | undefined, disabled: boolean | undefined, props: ButtonHTMLAttributes<HTMLButtonElement>) {
  const [focused, setFocused] = useState(false);
  return {
    onFocusCapture: (event: React.FocusEvent<HTMLButtonElement>) => {
      setFocused(true);
      props.onFocusCapture?.(event);
    },
    onBlurCapture: (event: React.FocusEvent<HTMLButtonElement>) => {
      setFocused(false);
      props.onBlurCapture?.(event);
    },
    disabled: loading ? !focused : disabled,
    ...(loading && { "aria-disabled": true, onClick: (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    } }),
  };
}

export const Button = forwardRef<HTMLButtonElement, DsButtonProps>(
  function Button(
    { className, variant, size, block, icon, iconAfter, loading, children, disabled, value, onClick, "aria-busy": ariaBusy, ...props },
    ref,
  ) {
    const busy = loading || ariaBusy === true || ariaBusy === "true";
    return (
      <ShadcnButton
        ref={ref}
        data-variant={variant ?? "secondary"}
        type={props.type ?? "button"}
        aria-busy={busy ? "true" : undefined}
        value={value === undefined ? undefined : String(value)}
        onClick={onClick}
        className={cn(buttonVariants({ variant, size, block }), className)}
        {...props}
        {...useLoadingButton(loading, disabled, props)}
      >
        {loading && !icon ? (
          <><span className="absolute">{spinner}</span><span className="opacity-0">{children}</span></>
        ) : (
          <>{loading ? spinner : icon}{children}</>
        )}
        {iconAfter}
      </ShadcnButton>
    );
  },
);

export const BareButton = ShadcnButton;

export interface DsButtonLinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "color">,
    VariantProps<typeof buttonVariants> {
  icon?: ReactNode;
  iconAfter?: ReactNode;
}

export const ButtonLink = forwardRef<HTMLAnchorElement, DsButtonLinkProps>(
  function ButtonLink(
    { className, variant, size, block, icon, iconAfter, children, ...props },
    ref,
  ) {
    return (
      <ShadcnButton asChild className={cn(buttonVariants({ variant, size, block }), className)}>
        <a ref={ref} {...props}>
          {icon}
          {children}
          {iconAfter}
        </a>
      </ShadcnButton>
    );
  },
);

export interface DsIconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">,
    VariantProps<typeof iconButtonVariants> {
  label: string;
  icon: ReactNode;
  loading?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, DsIconButtonProps>(
  function IconButton(
    { className, variant, size, label, icon, loading, disabled, title, ...props },
    ref,
  ) {
    const button = (
      <ShadcnButton
        ref={ref}
        type={props.type ?? "button"}
        aria-label={label}
        aria-busy={loading || undefined}
        className={cn(iconButtonVariants({ variant, size }), className)}
        {...props}
        {...useLoadingButton(loading, disabled, props)}
      >
        {loading ? spinner : icon}
      </ShadcnButton>
    );
    return <Tooltip content={title ?? label}>{button}</Tooltip>;
  },
);

export function VisuallyHidden({ children }: { children: ReactNode }) {
  return <RadixVisuallyHidden>{children}</RadixVisuallyHidden>;
}
