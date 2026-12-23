import type { HTMLAttributes, ReactNode, TdHTMLAttributes, ThHTMLAttributes } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsFocus, dsMotion } from "../theme/tokens.js";

export type DsTableKind = "list" | "compare" | "sheet";
export type DsTablePlace = "page" | "panel" | "card";

export function Table({ label, kind = "list", on = "card", density = "normal", layout = "auto", rowCount, className, children }: {
  label: string;
  kind?: DsTableKind;
  on?: DsTablePlace;
  density?: "normal" | "tight";
  layout?: "auto" | "fixed";
  rowCount?: number;
  className?: string;
  children: ReactNode;
}) {
  const table = <table aria-label={label} aria-rowcount={rowCount} data-kind={kind} data-on={on} data-density={density}
    className={cn("ds-table", layout === "fixed" && "table-fixed", className)}>{children}</table>;
  if (kind === "compare") return <div className="ds-table-fit">{table}</div>;
  if (kind === "sheet") return <div role="region" aria-label={`${label}, scrolls sideways`} tabIndex={0} data-on={on} className={cn("ds-table-scroll", dsFocus)}>{table}</div>;
  return table;
}

export function THead({ className, children }: { className?: string; children: ReactNode }) {
  return <thead className={cn("ds-table-header", className)}>{children}</thead>;
}

export function TBody({ className, children }: { className?: string; children: ReactNode }) {
  return <tbody className={cn("ds-table-body", className)}>{children}</tbody>;
}

export function TR({ selected, interactive, open, className, children, ...props }: {
  selected?: boolean;
  interactive?: boolean;
  open?: boolean;
} & HTMLAttributes<HTMLTableRowElement>) {
  return <tr aria-selected={selected} data-selected={selected || undefined} data-interactive={interactive || undefined} data-open={open || undefined}
    className={cn("ds-table-row", dsMotion.fast, className)} {...props}>{children}</tr>;
}

export type DsSortDirection = "ascending" | "descending" | "none";

export function TH({ align = "left", sort, onSort, className, children, ...props }: ThHTMLAttributes<HTMLTableCellElement> & {
  align?: "left" | "right";
  sort?: DsSortDirection;
  onSort?: () => void;
}) {
  const SortIcon = sort === "ascending" ? ArrowUp : ArrowDown;
  return <th scope="col" aria-sort={sort} data-align={align} className={cn("ds-table-cell", className)} {...props}>
    {onSort ? <button type="button" onClick={onSort} className={cn("ds-table-sort", dsFocus, dsMotion.fast)}>{children}<SortIcon aria-hidden /></button> : children}
  </th>;
}

const isMissing = (value: ReactNode): boolean => value === undefined || value === null || value === "";

export function TableValue({ children }: { children?: ReactNode }) {
  return isMissing(children) ? <span className="ds-table-missing"><span aria-hidden>—</span><span className="sr-only">No value</span></span> : children;
}

export function TD({ align = "left", tone, cut, className, children, ...props }: TdHTMLAttributes<HTMLTableCellElement> & {
  align?: "left" | "right";
  tone?: "quiet" | "attention";
  cut?: string;
}) {
  const value = <TableValue>{children}</TableValue>;
  return <td data-align={align} data-tone={tone} data-cut={cut === undefined ? undefined : ""} className={cn("ds-table-cell", className)} {...props}>
    {cut === undefined ? value : <span className="ds-table-cut" title={cut}>{value}</span>}
  </td>;
}
