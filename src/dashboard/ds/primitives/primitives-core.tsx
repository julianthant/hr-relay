import {
  forwardRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { Root as RadixVisuallyHidden } from "@radix-ui/react-visually-hidden";
import { type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { ShadcnButton } from "./shadcn-button.js";
import { buttonVariants, iconButtonVariants } from "./primitives-button-variants.js";
import { dsIcon } from "../theme/tokens.js";

export type DsButtonVariant = NonNullable<
  VariantProps<typeof buttonVariants>["variant"]
>;

export interface DsButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "color">,
    VariantProps<typeof buttonVariants> {
  icon?: ReactNode;
  iconAfter?: ReactNode;
  loading?: boolean;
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
        disabled={disabled || loading}
        value={value === undefined ? undefined : String(value)}
        onClick={onClick}
        className={cn(buttonVariants({ variant, size, block }), className)}
        {...props}
      >
        {loading ? (
          <Loader2 aria-hidden className={cn(dsIcon.md, "animate-spin motion-reduce:animate-none")} />
        ) : (
          icon
        )}
        {children}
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
    return (
      <ShadcnButton
        ref={ref}
        type={props.type ?? "button"}
        aria-label={label}
        title={(title ?? label) || undefined}
        aria-busy={loading || undefined}
        disabled={disabled ?? loading}
        className={cn(iconButtonVariants({ variant, size }), className)}
        {...props}
      >
        {loading ? (
          <Loader2 aria-hidden className={cn(dsIcon.md, "animate-spin motion-reduce:animate-none")} />
        ) : (
          icon
        )}
      </ShadcnButton>
    );
  },
);

export function VisuallyHidden({ children }: { children: ReactNode }) {
  return <RadixVisuallyHidden>{children}</RadixVisuallyHidden>;
}
