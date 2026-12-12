import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import { ChartNoAxesColumn, Circle, CircleAlert, CircleCheck, Clock, FileSpreadsheet, ListTree, LoaderCircle, Play, Settings, Table2, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Kbd, SearchInput, Skeleton } from "../../../ds/ui.js";
import { workflowIcon } from "../../workflows/workflow-icons.js";
import { dsLayer } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/utils.js";
import { PALETTE_FILTERS, paletteRowValue, paletteSections, type PaletteAction, type PaletteFilter, type PaletteRow, type PaletteSection, type PaletteSheet, type PaletteWorkflow } from "./search-palette-model.js";
import type { NavbarSearchResult } from "./navbar-view-model.js";
import "./search-palette.css";

const TONE_CLASS = { danger: "text-ui-danger", warning: "text-ui-warning", positive: "text-ui-positive", info: "text-ui-info", neutral: "" } as const;
const TONE_ICON: Record<keyof typeof TONE_CLASS, LucideIcon> = { danger: CircleAlert, warning: Clock, positive: CircleCheck, info: LoaderCircle, neutral: Circle };
const ACTION_ICON: Record<PaletteAction, LucideIcon> = { start: Play, spreadsheets: Table2, explorer: ListTree, analytics: ChartNoAxesColumn, settings: Settings };

function RowIcon({ row }: { row: PaletteRow }) {
  if (row.kind === "run") { const Icon = TONE_ICON[row.tone]; return <Icon aria-hidden className={cn(TONE_CLASS[row.tone], row.tone === "info" && "animate-spin motion-reduce:animate-none")} />; }
  if (row.kind === "action") { const Icon = ACTION_ICON[row.id]; return <Icon aria-hidden />; }
  if (row.kind === "workflow") { const Icon = workflowIcon(row.icon); return <Icon aria-hidden />; }
  return <FileSpreadsheet aria-hidden />;
}

export type SearchPaletteResults = Readonly<{ runs: readonly NavbarSearchResult[]; runsMatched?: boolean; loading?: boolean; workflows: readonly PaletteWorkflow[]; sheets: readonly PaletteSheet[]; startKey?: string | undefined }>;
export type SearchPaletteHandlers = Readonly<{ onAction: (action: PaletteAction) => void; onWorkflow: (id: string) => void; onRun: (result: NavbarSearchResult) => void; onMoreRuns?: (() => void) | undefined }>;

function watchSelection(root: HTMLElement | null) {
  if (!root) return;
  const sync = () => {
    const input = root.querySelector("[cmdk-input]");
    const selected = root.querySelector('[cmdk-item][aria-selected="true"]');
    if (input && selected) input.setAttribute("aria-activedescendant", selected.id);
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-selected"] });
  return () => observer.disconnect();
}

function PaletteItem({ row, startKey, onChoose }: { row: PaletteRow; startKey?: string | undefined; onChoose: (row: PaletteRow) => void }) {
  return <Command.Item value={paletteRowValue(row)} disabled={row.kind === "run" && row.result.unopenable === true} className="search-palette-row" onSelect={() => onChoose(row)}>
    <RowIcon row={row} /><span className="search-palette-row-label">{row.label}</span>
    {row.kind === "action" && row.id === "start" && startKey && <Kbd>{startKey}</Kbd>}
    {(row.kind === "run" || row.kind === "sheet") && <span className="search-palette-row-tag">{row.tag}</span>}
  </Command.Item>;
}

function RunSkeletons() {
  return <div role="status" aria-label="Loading runs" className="search-palette-skeletons">
    <div aria-hidden className="search-palette-label">Runs</div>
    {[0, 1, 2].map(index => <div key={index} aria-hidden className="search-palette-row search-palette-skeleton-row"><Skeleton className="size-4 shrink-0 rounded-full" /><Skeleton className="h-3 flex-1" /><Skeleton className="h-3 w-16" /></div>)}
  </div>;
}

function PaletteList({ list, sections, loading, startKey, onMoreRuns, onChoose }: { list: RefObject<HTMLDivElement | null>; sections: readonly PaletteSection[]; loading: boolean; startKey?: string | undefined;
  onMoreRuns?: (() => void) | undefined; onChoose: (row: PaletteRow) => void }) {
  return <Command.List ref={list} label="Results" className="search-palette-list" onScroll={event => { const list = event.currentTarget; if (onMoreRuns && list.scrollHeight - list.scrollTop - list.clientHeight < list.clientHeight) onMoreRuns(); }}>
    {sections.length === 0 && !loading && <p role="status" className="search-palette-empty">No matches</p>}
    {sections.map(section => <Command.Group key={section.id} aria-label={section.label}>
      <div aria-hidden className="search-palette-label">{section.label}</div>
      {section.rows.map(row => <PaletteItem key={paletteRowValue(row)} row={row} startKey={startKey} onChoose={onChoose} />)}
    </Command.Group>)}
    {loading && <RunSkeletons />}
  </Command.List>;
}

export function SearchPalette({ open, onOpenChange, query, onQuery, results, handlers, notice, onCloseAutoFocus }: {
  open: boolean; onOpenChange: (open: boolean) => void; query: string; onQuery: (query: string) => void;
  results: SearchPaletteResults; handlers: SearchPaletteHandlers; notice: string; onCloseAutoFocus: (event: Event) => void;
}) {
  const { runs, runsMatched, loading = false, workflows, sheets, startKey } = results;
  const { onAction, onWorkflow, onRun, onMoreRuns } = handlers;
  const [filter, setFilter] = useState<PaletteFilter>("all");
  if (!open && filter !== "all") setFilter("all");
  const sections = useMemo(() => paletteSections({ query, filter, runs, runsMatched, workflows, sheets }), [query, filter, runs, runsMatched, workflows, sheets]);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { const el = list.current; if (open && filter === "runs" && onMoreRuns && el && el.scrollHeight <= el.clientHeight) onMoreRuns(); }, [open, filter, onMoreRuns, sections]);
  const choose = (row: PaletteRow) => {
    if (row.kind === "run") onRun(row.result);
    else { onOpenChange(false); if (row.kind === "action") onAction(row.id); else if (row.kind === "workflow") onWorkflow(row.id); else onAction("spreadsheets"); }
  };
  return <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className={cn("search-palette-scrim", dsLayer.modal)} />
      <DialogPrimitive.Content aria-describedby={undefined} className={cn("search-palette ds-menu-surface font-ui", dsLayer.modal)} onOpenAutoFocus={event => { event.preventDefault(); field.current?.focus(); }} onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={event => { if (query !== "") { event.preventDefault(); onQuery(""); } }}>
        <DialogPrimitive.Title className="sr-only">Search Relay</DialogPrimitive.Title>
        <Command ref={watchSelection} shouldFilter={false} loop label="Search Relay" className="flex min-h-0 flex-1 flex-col">
          <div className="search-palette-field"><Command.Input asChild value={query} onValueChange={onQuery}><SearchInput ref={field} aria-label="Search Relay" placeholder="Search Relay" onClear={() => onQuery("")} /></Command.Input></div>
          <PaletteList list={list} sections={sections} loading={loading} startKey={startKey} onMoreRuns={onMoreRuns} onChoose={choose} />
          <div className="search-palette-chips" role="group" aria-label="Filter results">
            {PALETTE_FILTERS.map(chip => <button key={chip.id} type="button" aria-pressed={filter === chip.id} onClick={() => setFilter(chip.id)}>{chip.label}</button>)}
          </div>
        </Command>
        {notice && <p role="status" className="search-palette-notice">{notice}</p>}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}
