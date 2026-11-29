/** Adapted from shadcn/ui Button (MIT)
 * https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/button.tsx */
import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/utils.js";

export const ShadcnButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(
  function ShadcnButton({ className, type = "button", ...props }, ref) {
    return <button ref={ref} type={type} data-slot="button" className={cn("min-h-6 min-w-6", className)} {...props} />;
  },
);
