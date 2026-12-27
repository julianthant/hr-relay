import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import { ChartNoAxesColumn, ClipboardList, Ellipsis, FileSpreadsheet, ListTree, Pause, Play, Search, Settings, Table2, TriangleAlert, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { FailureNotice, Kbd, SearchInput, Skeleton } from "../../../ds/ui.js";
import { PROPOSED_STATUS } from "../../shared/status/status-model.js";
import { workflowIcon } from "../../workflows/workflow-icons.js";
import { dsLayer } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";
import { PALETTE_FILTERS, paletteRowValue, paletteSections, type PaletteAction, type PaletteFilter, type PaletteRow, type PaletteSection, type PaletteWorkflow } from "./search-palette-model.js";
import type { NavbarData, NavbarSearchResult } from "./navbar-view-model.js";
import "./search-palette.css";

const ACTION_ICON: Record<PaletteAction, LucideIcon> = { start: Play, spreadsheets: Table2, records: ClipboardList, explorer: ListTree, analytics: ChartNoAxesColumn, settings: Settings };

function RunIcon({ result: { status, paused } }: { result: NavbarSearchResult }) {
  const spec = PROPOSED_STATUS[paused ? "queued" : status];
  const Icon = paused ? Pause : spec.icon;
  return <Icon aria-hidden data-run-mark={status} className={spec.iconClass} />;
}

function RowIcon({ row }: { row: PaletteRow }) {
  if (row.kind === "run") return <RunIcon result={row.result} />;
  if (row.kind === "more") return <Ellipsis aria-hidden />;
  if (row.kind === "action") { const Icon = ACTION_ICON[row.id]; return <Icon aria-hidden />; }
  if (row.kind === "workflow") { const Icon = workflowIcon(row.icon); return <Icon aria-hidden />; }
  return <FileSpreadsheet aria-hidden />;
}

type SearchPaletteHandlers = Readonly<{
  onAction: (action: PaletteAction, spreadsheet?: string, close?: () => void) => void; onWorkflow: (id: string) => void; onRun: (result: NavbarSearchResult) => void }>;

function watchSelection(root: HTMLElement | null) {
  if (!root) return;
  const sync = () => {
    const input = root.querySelector("[cmdk-input]");
    const selected = root.querySelector('[cmdk-item][aria-selected="true"]');
    if (selected) input?.setAttribute("aria-activedescendant", selected.id);
    else input?.removeAttribute("aria-activedescendant");
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-selected"] });
  return () => observer.disconnect();
}

function RunSkeletons() {
  return <div role="status" aria-label="Loading runs" className="search-palette-skeletons">
    <div aria-hidden className="search-palette-label">Runs</div>
    {[0, 1, 2].map(index => <div key={index} aria-hidden className="search-palette-row search-palette-skeleton-row"><Skeleton className="size-4 shrink-0 rounded-full" /><Skeleton className="h-3 flex-1" /><Skeleton className="h-3 w-16" /></div>)}
  </div>;
}

function PaletteGroup({ section, startKey, onChoose, retry }: {
  section: PaletteSection; startKey?: string | undefined; onChoose: (row: PaletteRow) => void; retry: (() => void) | undefined;
}) {
  return <Command.Group aria-label={section.label}>
    <div aria-hidden className="search-palette-label">{section.label}</div>
    {section.rows.map(row => retry && row.kind === "more" ? null : <Command.Item key={paletteRowValue(row)} value={paletteRowValue(row)}
      disabled={row.kind === "run" && row.result.unopenable === true} className="search-palette-row" onSelect={() => onChoose(row)}>
      <RowIcon row={row} /><span className="search-palette-row-label">{row.label}</span>
      {row.kind === "action" && row.id === "start" && startKey && <Kbd>{startKey}</Kbd>}
      {(row.kind === "run" || row.kind === "sheet") && <span className="search-palette-row-tag">{row.tag}</span>}
    </Command.Item>)}
    {retry && <div onKeyDown={event => { if (event.key === "Enter") event.stopPropagation(); }}>
      <FailureNotice form="row" sentence="Could not load more runs" action={{ label: "Retry", onClick: retry }} />
    </div>}
  </Command.Group>;
}

function searchState(data: NavbarData, filter: PaletteFilter, refusal: string) {
  const runs = filter === "all" || filter === "runs";
  const sheets = filter === "all" || filter === "spreadsheets";
  const missing = [runs && data.unavailable && "runs", sheets && data.sheetsUnavailable && "spreadsheets"].filter(Boolean);
  const notice = [runs && refusal.replace(/\.$/u, ""), missing.length > 0 && `Could not load ${missing.join(" or ")}`].filter(Boolean).join(" · ");
  return { notice, loading: runs && data.loading, onMoreRuns: runs ? data.more : undefined };
}

export function SearchPalette({ open, onOpenChange, query, onQuery, data, workflows, startKey, handlers, notice: refusal, onCloseAutoFocus }: {
  open: boolean; onOpenChange: (open: boolean) => void; query: string; onQuery: (query: string) => void;
  data: NavbarData; workflows: readonly PaletteWorkflow[]; startKey?: string | undefined;
  handlers: SearchPaletteHandlers; notice: string; onCloseAutoFocus: (event: Event) => void;
}) {
  const { onAction, onWorkflow, onRun } = handlers;
  const [filter, setFilter] = useState<PaletteFilter>("all");
  if (!open && filter !== "all") setFilter("all");
  const { notice, loading, onMoreRuns } = searchState(data, filter, refusal);
  const sections = useMemo(() => !open ? [] : paletteSections({
    query, filter, workflows, runs: data.unavailable ? [] : data.results, totalMatches: data.totalMatches, sheets: data.sheetsUnavailable ? [] : data.sheets ?? [],
  }), [open, query, filter, workflows, data]);
  const empty = sections.length === 0 && !loading;
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open || filter !== "runs" || !onMoreRuns) return;
    const fill = () => {
      if (document.visibilityState === "hidden") return;
      document.removeEventListener("visibilitychange", fill);
      const el = list.current;
      if (el && el.scrollHeight <= el.clientHeight) onMoreRuns();
    };
    if (document.visibilityState !== "hidden") return fill();
    document.addEventListener("visibilitychange", fill);
    return () => document.removeEventListener("visibilitychange", fill);
  }, [open, filter, onMoreRuns, sections]);
  const applyFilter = (next: PaletteFilter) => {
    setFilter(next);
    field.current?.focus();
  };
  const choose = (row: PaletteRow) => {
    if (row.kind === "run") {
      field.current?.focus();
      onRun(row.result);
    }
    else if (row.kind === "more") applyFilter("runs");
    else if (row.kind === "sheet" || row.kind === "action" && row.id === "spreadsheets") {
      onAction("spreadsheets", row.kind === "sheet" ? row.id : undefined, () => onOpenChange(false));
    }
    else {
      onOpenChange(false);
      if (row.kind === "action") onAction(row.id);
      else onWorkflow(row.id);
    }
  };
  return <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
    {open && <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className={cn("search-palette-scrim", dsLayer.modal)} />
      <DialogPrimitive.Content aria-describedby={undefined} className={cn("search-palette ds-menu-surface font-ui", dsLayer.modal)} onOpenAutoFocus={event => { event.preventDefault(); field.current?.focus(); }} onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={event => { if (query !== "") { event.preventDefault(); onQuery(""); } }}>
        <DialogPrimitive.Title className="sr-only">Search Relay</DialogPrimitive.Title>
        <Command ref={watchSelection} shouldFilter={false} loop label="Search Relay" className="flex min-h-0 flex-1 flex-col">
          <div className="search-palette-field"><Command.Input asChild value={query} onValueChange={onQuery}><SearchInput ref={field} aria-label="Search Relay" placeholder="Search Relay" onClear={() => onQuery("")} /></Command.Input></div>
          <div className="search-palette-feedback">{!empty && notice && <p role="status" className="search-palette-notice">{notice}</p>}</div>
          <Command.List ref={list} label="Results" className="search-palette-list" onScroll={event => {
            if (!onMoreRuns || document.visibilityState === "hidden") return;
            const list = event.currentTarget;
            if (list.scrollHeight - list.scrollTop - list.clientHeight < list.clientHeight) onMoreRuns();
          }}>
            {empty && <p role="status" className="search-palette-empty">{notice ? <TriangleAlert aria-hidden /> : <Search aria-hidden />}{notice || "No matches"}</p>}
            {sections.map(section => <PaletteGroup key={section.id} section={section} startKey={startKey} onChoose={choose}
              retry={section.id === "runs" ? data.retryMore : undefined} />)}
            {loading && <RunSkeletons />}
          </Command.List>
          <div className="search-palette-chips" role="group" aria-label="Filter results" onKeyDown={event => { if (event.key !== "Tab" && event.key !== "Escape") event.stopPropagation(); }}>
            {PALETTE_FILTERS.map(chip => <button key={chip.id} type="button" aria-pressed={filter === chip.id} onClick={() => applyFilter(chip.id)}>{chip.label}</button>)}
          </div>
        </Command>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>}
  </DialogPrimitive.Root>;
}
