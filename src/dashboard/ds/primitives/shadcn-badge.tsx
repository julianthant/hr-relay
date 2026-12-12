/** Adapted from shadcn/ui Badge (MIT)
 * https://github.com/shadcn-ui/ui/blob/main/apps/v4/registry/bases/radix/ui/badge.tsx */
import { forwardRef, type HTMLAttributes } from "react";
import { cn } from "../../lib/class-names.js";

export const ShadcnBadge = forwardRef<HTMLSpanElement, HTMLAttributes<HTMLSpanElement>>(
  function ShadcnBadge({ className, ...props }, ref) {
    return <span ref={ref} data-slot="badge" className={cn(className)} {...props} />;
  },
);
