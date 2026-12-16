import { type ReactNode } from "react";
import { cn } from "../../lib/class-names.js";
import { dsText } from "../theme/tokens.js";

export function KeyValueList({
  items,
  className,
}: {
  items: { key: string; value: ReactNode; tone?: "default" | "warning" | "danger" }[];
  className?: string;
}) {
  return (
    <dl className={cn("grid grid-cols-[auto_1fr] gap-x-[var(--ds-space-cozy)] gap-y-[var(--ds-space-snug)]", className)}>
      {items.map((item) => (
        <div key={item.key} className="contents">
          <dt className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{item.key}</dt>
          <dd
            className={cn(
              dsText.body,
              dsText.nums,
              "min-w-0 truncate",
              item.tone === "warning"
                ? "text-[color:var(--ds-status-waiting-fg)]"
                : item.tone === "danger"
                  ? "text-[color:var(--ds-danger)]"
                  : "text-[color:var(--ds-fg)]",
            )}
          >
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}
