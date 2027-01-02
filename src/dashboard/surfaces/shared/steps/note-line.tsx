import type { ReactNode } from "react";
import { Info } from "lucide-react";
import { cn } from "../../../lib/class-names.js";

export type NoteTone = "positive" | "danger" | "info";

export function NoteLine({ message, tone, icon }: { message: string; tone?: NoteTone; icon?: ReactNode }) {
  return <div className={cn("grid grid-cols-[1rem_minmax(0,1fr)] items-baseline gap-3 py-1 text-body", tone === "positive" ? "text-ui-positive" : tone === "danger" ? "text-ui-danger" : tone === "info" ? "text-ui-info" : "text-ui-secondary")}>{icon ?? <Info aria-hidden className="size-3.5 self-start translate-y-0.5 text-ui-muted" />}<p className="m-0 min-w-0 text-balance [overflow-wrap:break-word]">{message}</p></div>;
}
