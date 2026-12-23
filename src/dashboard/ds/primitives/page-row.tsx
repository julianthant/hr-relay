import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePageRow, type PageRow } from "./page-row-model.js";

export function PageRowParts({ row, title, actions }: { row: PageRow; title: ReactNode; actions?: ReactNode }) {
  return <>
    {row.title && createPortal(title, row.title)}
    {row.actions && actions && createPortal(actions, row.actions)}
  </>;
}

export function PageRowHeader({ label, className, title, actions }: { label: string; className: string; title: ReactNode; actions: ReactNode }) {
  const row = usePageRow();
  if (row) return <PageRowParts row={row} title={title} actions={actions} />;
  return <header aria-label={label} className={className}>{title}{actions}</header>;
}
