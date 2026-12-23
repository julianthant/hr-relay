import type { ReactNode, Ref } from "react";
import { EqualNot } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import type { DsStatus } from "./status-model.js";
import { Skeleton } from "./primitives-atoms.js";
import { TD, TR } from "./primitives-data.js";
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

export function TableDiffers() {
  return <><EqualNot aria-hidden className="ds-table-differs" /><span className="sr-only">Differs: </span></>;
}

export function TableMessage({ columns, icon, title, action }: { columns: number; icon: ReactNode; title: string; action?: ReactNode }) {
  return <TR><TD colSpan={columns} className="ds-table-message"><div role="status">{icon}<span>{title}</span>{action}</div></TD></TR>;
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
