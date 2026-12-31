import { useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Plus, Table2, X } from "lucide-react";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuItemCopy, DropdownMenuTrigger, IconButton, SearchInput, Tooltip } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { DropdownMenuGroup, DropdownMenuLabel } from "../../ds/primitives/dropdown-menu.js";
import { DropdownMenuCheckboxItem, DropdownMenuRadioGroup, DropdownMenuRadioItem } from "../../ds/primitives/dropdown-menu-selection.js";
import { handleSearchMenuKey } from "../../ds/primitives/overlay-model.js";
import { RunHeading, RunList, RunListRow } from "../../ds/primitives/run-list.js";

export interface SheetWorksheet { readonly sheetId: string; readonly sheetName: string }

export interface PickerOption { readonly libraryId: string; readonly name: string; readonly description?: string; readonly tooltip?: string; readonly pinned: boolean; readonly disabled: boolean }

const GUIDANCE = "Pinned spreadsheets show here.";

export function SpreadsheetPicker({ label, options, busy, onPick }: {
  label: string; options: readonly PickerOption[]; busy: boolean; onPick: (libraryId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLowerCase();
  const found = needle === "" ? options.filter(option => option.pinned)
    : options.filter(option => option.name.toLowerCase().includes(needle)).toSorted((a, b) => a.name.localeCompare(b.name));
  return <DropdownMenu open={open} onOpenChange={nextOpen => {
    setOpen(nextOpen);
    if (nextOpen) setQuery("");
  }}>
    <DropdownMenuTrigger asChild><Button variant="secondary" disabled={busy} icon={<Plus aria-hidden className={dsIcon.md} />}>{label}</Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="max-h-80 w-80 overflow-y-auto" onKeyDownCapture={event => handleSearchMenuKey(event, search.current, () => setOpen(false))}>
      <div className="p-1" onKeyDown={event => { if (!["Escape", "ArrowDown", "ArrowUp"].includes(event.key)) event.stopPropagation(); }}>
        <SearchInput ref={search} aria-label="Find a spreadsheet" placeholder="Find a spreadsheet" value={query} onChange={event => setQuery(event.target.value)} autoComplete="off" spellCheck={false} />
      </div>
      {needle === "" && found.length > 0 && <DropdownMenuGroup><DropdownMenuLabel>Pinned</DropdownMenuLabel></DropdownMenuGroup>}
      {found.length === 0 && <p className="m-0 p-2 text-body text-ui-muted">{needle === "" ? GUIDANCE : "No spreadsheets match."}</p>}
      {found.length > 0 && <>{found.map(option => <Tooltip key={option.libraryId} content={option.tooltip ?? option.name} side="right" variant="wrap" whenCut={!option.tooltip}>
        <div role="group" aria-label={option.tooltip ?? option.name}>
        <DropdownMenuItem disabled={option.disabled} onClick={() => onPick(option.libraryId)}>
          <DropdownMenuItemCopy title={option.name} description={option.description} />
        </DropdownMenuItem>
      </div></Tooltip>)}</>}
    </DropdownMenuContent>
  </DropdownMenu>;
}

function onlyPicked(picked: readonly string[], mode: "one" | "many", readOnly: boolean): string | undefined {
  return mode === "many" && !readOnly && picked.length === 1 ? picked[0] : undefined;
}

function WorksheetMenu({ owner, worksheets, picked, mode, disabled, max, readOnly, onChange }: {
  owner: string; worksheets: readonly SheetWorksheet[]; picked: readonly string[]; mode: "one" | "many"; disabled: boolean; max?: number | undefined; readOnly: boolean; onChange: (sheetIds: readonly string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLowerCase();
  const keepNoteId = useId();
  const keptId = onlyPicked(picked, mode, readOnly);
  const found = worksheets.filter(worksheet => worksheet.sheetName.toLowerCase().includes(needle)).toReversed();
  const names = worksheets.filter(worksheet => picked.includes(worksheet.sheetId)).map(worksheet => worksheet.sheetName);
  const text = names.length === 0 ? "Choose worksheet" : names.length === 1 ? names[0] : `${names.length} worksheets`;
  return <DropdownMenu open={open} onOpenChange={nextOpen => {
    setOpen(nextOpen);
    if (nextOpen) setQuery("");
  }}>
    <DropdownMenuTrigger asChild><Button variant="outline" size="sm" disabled={disabled} aria-label={mode === "one" ? `${owner} worksheet, ${names[0] ?? "none chosen"}` : `${owner} worksheets, ${names.length === 0 ? "none chosen" : text}`}
      className="ds-menu-trigger max-w-48 min-w-0" iconAfter={<ChevronDown aria-hidden className={dsIcon.sm} />}><span className="min-w-0 truncate">{text}</span></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-64" onKeyDownCapture={event => handleSearchMenuKey(event, search.current, () => setOpen(false))}>
      <div className="p-1" onKeyDown={event => { if (!["Escape", "ArrowDown", "ArrowUp"].includes(event.key)) event.stopPropagation(); }}>
        <SearchInput ref={search} aria-label="Find a worksheet" placeholder="Find a worksheet" value={query} onChange={event => setQuery(event.target.value)} autoComplete="off" spellCheck={false} />
      </div>
      <DropdownMenuGroup aria-label={`${owner} worksheets`} className="max-h-56 overflow-y-auto">
        {mode === "one"
          ? <DropdownMenuRadioGroup value={picked[0] ?? ""} onValueChange={sheetId => { if (!readOnly) onChange([sheetId]); }}>
            {found.map(worksheet => <DropdownMenuRadioItem key={worksheet.sheetId} value={worksheet.sheetId}
              {...(readOnly ? { "aria-disabled": true } : {})}>{worksheet.sheetName}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
          : found.map(worksheet => <DropdownMenuCheckboxItem key={worksheet.sheetId} checked={picked.includes(worksheet.sheetId)}
            {...(readOnly ? { "aria-disabled": true } : {})}
            aria-describedby={worksheet.sheetId === keptId ? keepNoteId : undefined}
            disabled={worksheet.sheetId === keptId || !readOnly && max !== undefined && picked.length >= max && !picked.includes(worksheet.sheetId)}
            onCheckedChange={on => {
              if (readOnly) return;
              const next = on === true ? [...picked, worksheet.sheetId] : picked.filter(id => id !== worksheet.sheetId);
              if (next.length > 0) onChange(next);
            }}>{worksheet.sheetName}</DropdownMenuCheckboxItem>)}
      </DropdownMenuGroup>
      {found.length === 0 && <p className="m-0 p-2 text-body text-ui-muted">No worksheets match.</p>}
      {found.some(worksheet => worksheet.sheetId === keptId) && <p id={keepNoteId} className="ds-menu-label m-0">
        Keep one worksheet. Use Remove beside this menu to take out the spreadsheet.
      </p>}
      <p className="ds-menu-label m-0">{max !== undefined && picked.length >= max ? `${max} worksheets is the most for one run` : worksheets.length === 1 ? "1 worksheet" : `${worksheets.length} worksheets`}</p>
    </DropdownMenuContent>
  </DropdownMenu>;
}

interface WorksheetChoice {
  readonly worksheets: readonly SheetWorksheet[];
  readonly picked: readonly string[];
  readonly mode: "one" | "many";
  readonly ready: boolean;
  readonly max?: number | undefined;
  readonly onChange: (sheetIds: readonly string[]) => void;
}

export function SpreadsheetRow({ name, note, sheets, busy, locked = false, onRemove, inspectWorksheets = false }: {
  name: string; note?: string | undefined; sheets: WorksheetChoice; busy: boolean; locked?: boolean; inspectWorksheets?: boolean;
  onRemove: () => void;
}) {
  return <RunListRow title={name} description={note} lead={<Table2 aria-hidden className={`${dsIcon.md} shrink-0 text-ui-muted`} />}>
    <WorksheetMenu owner={name} worksheets={sheets.worksheets} picked={sheets.picked} mode={sheets.mode} disabled={!sheets.ready || busy && !inspectWorksheets}
      readOnly={inspectWorksheets} max={sheets.max} onChange={sheets.onChange} />
    {!inspectWorksheets && <IconButton size="xs" label={`Remove ${name}`} disabled={locked} icon={<X aria-hidden className={dsIcon.md} />} onClick={onRemove} />}
  </RunListRow>;
}

export function SpreadsheetSection({ title, description, optional, picker, children }: {
  title: string; description?: string | undefined; optional?: boolean; picker: ReactNode; children?: ReactNode;
}) {
  return <div role="region" aria-label={title} className="flex min-w-0 flex-col gap-2.5">
    <div className="flex items-center justify-between gap-4"><RunHeading title={title} description={description} optional={optional} />{picker}</div>
    <RunList>{children || <p className="m-0 py-3 text-[12px] text-ui-muted">None added</p>}</RunList>
  </div>;
}
