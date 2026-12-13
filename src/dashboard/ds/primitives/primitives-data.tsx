import { Button as HeroButton } from "@heroui/react";
import { type HTMLAttributes, type ReactNode, type TdHTMLAttributes, type ThHTMLAttributes } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { ShadcnTable, ShadcnTableBody, ShadcnTableCell, ShadcnTableHead, ShadcnTableHeader, ShadcnTableRow } from "./shadcn-table.js";
import { dsFocus, dsIcon, dsLayer, dsMotion, dsText } from "../theme/tokens.js";

export function Table({
  label,
  layout = "auto",
  rowCount,
  className,
  children,
}: {
  label: string;
  layout?: "auto" | "fixed";
  rowCount?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <ShadcnTable
      aria-label={label}
      aria-rowcount={rowCount}
      className={cn(
        "w-full border-separate border-spacing-0 text-left",
        layout === "fixed" && "table-fixed",
        dsText.body,
        className,
      )}
    >
      {children}
    </ShadcnTable>
  );
}

export function THead({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <ShadcnTableHeader className={cn("sticky top-0", dsLayer.sticky, "bg-[var(--ds-surface-2)]", className)}>
      {children}
    </ShadcnTableHeader>
  );
}

export function TBody({ className, children }: { className?: string; children: ReactNode }) {
  return <ShadcnTableBody className={className}>{children}</ShadcnTableBody>;
}

export function TR({
  selected,
  interactive,
  className,
  children,
  ...props
}: {
  selected?: boolean;
  interactive?: boolean;
  className?: string;
  children: ReactNode;
} & HTMLAttributes<HTMLTableRowElement>) {
  return (
    <ShadcnTableRow
      aria-selected={selected}
      className={cn(
        "h-[var(--ds-h-row)]",
        dsMotion.base,
        interactive && "cursor-pointer hover:bg-[var(--ds-surface-2)]",
        selected && "bg-[var(--ds-surface-selected)]",
        className,
      )}
      {...props}
    >
      {children}
    </ShadcnTableRow>
  );
}

export type DsSortDirection = "ascending" | "descending" | "none";

export function TH({
  align = "left",
  sort,
  onSort,
  className,
  children,
  ...props
}: ThHTMLAttributes<HTMLTableCellElement> & {
  align?: "left" | "right" | "center";
  sort?: DsSortDirection;
  onSort?: () => void;
}) {
  const SortIcon = sort === "ascending" ? ArrowUp : sort === "descending" ? ArrowDown : ChevronsUpDown;
  return (
    <ShadcnTableHead
      scope="col"
      aria-sort={sort}
      className={cn(
        "border-b border-[color:var(--ds-border)] px-[var(--ds-space-base)] py-[var(--ds-space-snug)]",
        dsText.caps,
        "text-[color:var(--ds-fg-muted)]",
        align === "right" && "text-right",
        align === "center" && "text-center",
        className,
      )}
      {...props}
    >
      {onSort ? (
        <HeroButton
          type="button"
          variant="ghost"
          onClick={onSort}
          className={cn(
            "inline-flex h-auto w-auto min-w-0 cursor-pointer items-center gap-[var(--ds-space-tight)] whitespace-nowrap border-0 bg-transparent p-0 shadow-none",
            dsFocus,
            dsMotion.fast,
            "hover:text-[color:var(--ds-fg)]",
            "active:translate-y-px",
          )}
        >
          {children}
          <SortIcon aria-hidden className={cn(dsIcon.sm, sort === "none" && "opacity-40")} />
        </HeroButton>
      ) : (
        children
      )}
    </ShadcnTableHead>
  );
}

export function TD({
  align = "left",
  numeric,
  className,
  children,
  ...props
}: TdHTMLAttributes<HTMLTableCellElement> & {
  align?: "left" | "right" | "center";
  numeric?: boolean;
}) {
  return (
    <ShadcnTableCell
      className={cn(
        "border-b border-[color:var(--ds-border-subtle)] px-[var(--ds-space-base)] py-[var(--ds-space-snug)]",
        "text-[color:var(--ds-fg-secondary)]",
        align === "right" && "text-right",
        align === "center" && "text-center",
        numeric && dsText.nums,
        className,
      )}
      {...props}
    >
      {children}
    </ShadcnTableCell>
  );
}
