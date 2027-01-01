import { useState } from "react";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { Camera, ChevronDown, ClipboardList, Inbox, Info, Pencil, RotateCcw, Trash2 } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  BulletList, Button, ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuItemCopy, DropdownMenuLabel,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Kbd,
  Popover, PopoverContent, PopoverTrigger, SearchInput, Select, Switch, Table, TBody, TD, TH, THead, TR,
} from "../../ds/ui.js";
import { dsBorder, dsFocus, dsIcon, dsRadius, dsText } from "../../ds/theme/tokens.js";

export function ContextMenuSpecimen() {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          tabIndex={0}
          className={cn(
            "flex w-[260px] cursor-context-menu items-center justify-center border border-dashed",
            "h-[var(--ds-h-lg)]",
            dsRadius.md,
            dsFocus,
            dsText.body,
            "border-[color:var(--ds-border-strong)] bg-[var(--ds-surface-2)] text-[color:var(--ds-fg-muted)]",
          )}
        >
          Right-click me
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent label="Commands for the specimen row">
        <ContextMenuItem icon={<ClipboardList aria-hidden className={dsIcon.md} />}>Review</ContextMenuItem>
        <ContextMenuSeparator className={cn("my-[var(--ds-space-tight)] h-px border-t", dsBorder.subtle)} />
        <ContextMenuItem icon={<RotateCcw aria-hidden className={dsIcon.md} />}>Retry</ContextMenuItem>
        <ContextMenuItem icon={<Pencil aria-hidden className={dsIcon.md} />}>Name this run…</ContextMenuItem>
        <ContextMenuSeparator className={cn("my-[var(--ds-space-tight)] h-px border-t", dsBorder.subtle)} />
        <ContextMenuItem icon={<Trash2 aria-hidden className={dsIcon.md} />} tone="destructive" hint="asks first">
          Delete
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function SearchSpecimen() {
  return (
    <div className="ds-toolbar-row flex items-center gap-2">
    <span className="w-[280px]"><SearchInput aria-label="Search the specimen" placeholder="Search" shortcut={<Kbd>/</Kbd>} /></span>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="outline" className="ds-menu-trigger" iconAfter={<ChevronDown aria-hidden className="size-3.5" />}>Tags</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-[240px]">
        <div className="p-1" onKeyDown={event => { if (event.key !== "Escape") event.stopPropagation(); }}><SearchInput aria-label="Find a tag" placeholder="Find a tag" /></div>
        <DropdownMenuItem>Contact roster</DropdownMenuItem>
        <DropdownMenuItem>Pinned</DropdownMenuItem>
        <DropdownMenuItem>SharePoint</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    </div>
  );
}

export function PopoverSpecimens() {
  return (
    <>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="secondary">Why is this parked?</Button>
        </PopoverTrigger>
        <PopoverContent
          title="Why is this parked?"
          description="ws-140902-4c1a · Work-Study"
          width="lg"
        >
          <BulletList
            items={[
              "The UCPath save posted, but the read-back returned no confirmation.",
              "Nothing may claim this write landed until a human checks it.",
              "Resolving it needs the transaction number from the UCPath page.",
            ]}
          />
        </PopoverContent>
      </Popover>
      <Popover>
        <PopoverTrigger asChild>
          <IconButton label="About this trace id" icon={<Info aria-hidden className={dsIcon.md} />} />
        </PopoverTrigger>
        <PopoverContent title="About this trace id" width="sm" side="right" hideTitle>
          <span className={dsText.nums}>se-140211-9f3a</span> — workflow code,
          local time of day, and the first four characters of the run id.
        </PopoverContent>
      </Popover>
    </>
  );
}

export function KitMenus() {
  const [sort, setSort] = useState("newest");
  const [type, setType] = useState("all");
  const [mode, setMode] = useState("ask");
  const trigger = (label: string) => <DropdownMenuTrigger asChild><Button variant="outline" className="ds-menu-trigger" iconAfter={<ChevronDown aria-hidden />}>{label}</Button></DropdownMenuTrigger>;
  return <>
    <DropdownMenu>{trigger("Plain list")}
      <DropdownMenuContent align="start" className="w-[220px]">
        <DropdownMenuRadioGroup value={sort} onValueChange={setSort}>
          <DropdownMenuRadioItem value="newest">Newest first</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="oldest">Oldest first</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="name">Name</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
    <DropdownMenu>{trigger("With icons")}
      <DropdownMenuContent align="start" className="w-[220px]">
        <DropdownMenuItem><Pencil aria-hidden />Rename</DropdownMenuItem>
        <DropdownMenuItem><ClipboardList aria-hidden />Copy details</DropdownMenuItem>
        <DropdownMenuItem><Camera aria-hidden />Screenshots</DropdownMenuItem>
        <DropdownMenuItem disabled><Inbox aria-hidden />Archive</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <DropdownMenu>{trigger("With sections")}
      <DropdownMenuContent align="start" className="w-[240px]">
        <div className="px-0.5 pb-1" onKeyDown={event => { if (event.key !== "Escape") event.stopPropagation(); }}><SearchInput aria-label="Find an option" placeholder="Find an option" /></div>
        <DropdownMenuGroup><DropdownMenuLabel>Type</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={type} onValueChange={setType}>
            <DropdownMenuRadioItem value="all">All</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="runs">Runs</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup><DropdownMenuLabel>Sort by</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={sort} onValueChange={setSort}>
            <DropdownMenuRadioItem value="newest">Newest first</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="oldest">Oldest first</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
    <DropdownMenu>{trigger("Two-line items")}
      <DropdownMenuContent align="start" className="w-[300px]">
        <DropdownMenuRadioGroup value={mode} onValueChange={setMode}>
          <DropdownMenuRadioItem value="ask"><DropdownMenuItemCopy title="Ask first" description="Relay asks before each live write." /></DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="auto"><DropdownMenuItemCopy title="Run on its own" description="Only for dry runs and approved workflows." /></DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
    <Select aria-label="Version" value="v6" onChange={() => undefined} className="w-[96px]"><option value="v6">v6</option><option value="v5">v5</option></Select>
  </>;
}

export function KitRows() {
  return <div className="grid w-[640px] max-w-full gap-4">
    <RunList title="One-line and two-line rows">
      <RunListRow title="One-line row"><Select aria-label="Version" value="v6" onChange={() => undefined} className="w-[76px]"><option value="v6">v6</option></Select></RunListRow>
      <RunListRow title="Two-line row" description="A grey line under the title."><Button variant="secondary">Action</Button></RunListRow>
      <RunListRow title="Two-line row with a switch" description="Controls are 28px."><Switch hideLabel label="Example" checked onCheckedChange={() => undefined} className="!min-h-0 !w-auto !py-0" /></RunListRow>
    </RunList>
    <Table label="Rows example" on="page">
      <THead><TR><TH>Name</TH><TH>Source</TH><TH>Version</TH></TR></THead>
      <TBody>
        <TR><TD>Contact roster</TD><TD>SharePoint</TD><TD>v6</TD></TR>
        <TR><TD>I-9 tracker</TD><TD>Pinned</TD><TD>v3</TD></TR>
      </TBody>
    </Table>
  </div>;
}
