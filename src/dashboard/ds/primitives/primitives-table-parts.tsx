import type { ReactNode, Ref } from "react";
import { EqualNot } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import type { DsStatus } from "./status-model.js";
import { Skeleton } from "./primitives-atoms.js";
import { TableValue, TD, TR } from "./primitives-data.js";
import { StatusDot } from "./primitives-status.js";

export function TableMark({ className, children }: { className?: string; children: ReactNode }) {
  return <td className={cn("ds-table-cell ds-table-mark", className)}><span>{children}</span></td>;
}

export function TableActions({ children }: { children: ReactNode }) {
  return <td className="ds-table-cell ds-table-actions"><div>{children}</div></td>;
}

export function TableStatus({ status, children }: { status: DsStatus; children: ReactNode }) {
  return <span className="ds-table-status"><span aria-hidden className="ds-table-dot"><StatusDot status={status} /></span>{children}</span>;
}

export function TableDiffers({ children }: { children?: ReactNode }) {
  return <span><EqualNot aria-hidden className="ds-table-differs" /><TableValue>{children}</TableValue><span className="sr-only"> (differs)</span></span>;
}

export function TableMessage({ icon, title, action }: { icon: ReactNode; title: string; action?: ReactNode }) {
  return <div role="status" className="ds-table-message">{icon}<span>{title}</span>{action}</div>;
}

export function TableScroll({ ref, on = "page", region, className, children }: {
  ref?: Ref<HTMLDivElement>; on?: "page" | "panel" | "card"; region?: string; className?: string; children: ReactNode;
}) {
  return <div ref={ref} data-on={on} {...region !== undefined && { tabIndex: 0, role: "region", "aria-label": region }} className={cn("ds-table-scroll", className)}>{children}</div>;
}

const WIDTHS = ["w-32", "w-24", "w-28", "w-20"] as const;

export function TableSkeleton({ columns, rows }: { columns: number; rows: number }) {
  return Array.from({ length: rows }, (_, row) => <TR key={row}>
    {Array.from({ length: columns }, (_cell, column) => <TD key={column}><span className="flex h-[18px] items-center"><Skeleton className={cn("h-2.5", WIDTHS[(row + column) % WIDTHS.length])} /></span></TD>)}
  </TR>);
}
