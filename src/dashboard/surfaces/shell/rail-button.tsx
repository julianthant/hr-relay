import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { IconButton, Tooltip } from "../../ds/ui.js";

export function RailButton({ label, icon: Icon, side = "right", ...button }: { label: string; icon: LucideIcon; side?: "right" | "bottom" } & Omit<ComponentProps<typeof IconButton>, "label" | "icon">) {
  return <Tooltip side={side} content={label}><IconButton {...button} variant="ghost" size="sm" label={label} title="" icon={<Icon aria-hidden className="size-4" />} /></Tooltip>;
}
