import { useState } from "react";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import {
  Camera,
  ChevronDown,
  ClipboardList,
  Inbox,
  Info,
  Pencil,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { cn } from "../../lib/class-names.js";
import {
  Banner,
  ConfirmDialog,
  BulletList,
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  Drawer,
  DrawerContent,
  Field,
  IconButton,
  Input,
  Kbd,
  KeyValueList,
  SearchInput,
  Select,
  StatusPill,
  Switch,
  TimelineSteps,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  Well,
  dsBorder,
  dsFocus,
  dsIcon,
  dsRadius,
  dsText,
  useToasts,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuItemCopy,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ds/ui.js";
import { Row, Section } from "./section.js";
import { SAMPLE_STEPS } from "./specimens.js";

/* -------------------------------------------------------------- Overlays */

export function OverlaysSection() {
  const [dialog, setDialog] = useState(false);
  const [sized, setSized] = useState<"sm" | "md" | "lg" | null>(null);
  const [danger, setDanger] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const { toast } = useToasts();

  return (
    <Section
      id="overlays"
      title="Overlays"
      note="Radix owns focus: focus moves in on open and returns to the trigger on close, Escape dismisses, the rest of the page is hidden from assistive tech. A danger toast never auto-dismisses."
    >
      <Row label="Dialog sizes">
        {(["sm", "md", "lg"] as const).map((size) => (
          <Button key={size} variant="secondary" onClick={() => setSized(size)}>
            {size} · {{ sm: 400, md: 560, lg: 880 }[size]}px
          </Button>
        ))}
      </Row>
      <Row label="Dialog">
        <Button variant="secondary" onClick={() => setDialog(true)}>
          Open dialog
        </Button>
        <Button variant="dangerGhost" onClick={() => setDanger(true)}>
          Open destructive dialog
        </Button>
        <Button variant="secondary" onClick={() => setConfirm(true)}>
          Open confirm dialog
        </Button>
        <Button variant="secondary" onClick={() => setDrawer(true)}>
          Open drawer
        </Button>
      </Row>
      {/* Provide keyboard access to the object’s context menu as well as right-click. */}
      <Row label="ContextMenu">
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
      </Row>
      <Row label="Toast">
        <Button
          size="sm"
          onClick={() => toast({ tone: "info", title: "Run queued", description: "se-140211-9f3a" })}
        >
          Info
        </Button>
        <Button size="sm" onClick={() => toast({ tone: "success", title: "12 records verified" })}>
          Success
        </Button>
        <Button
          size="sm"
          onClick={() =>
            toast({
              tone: "warning",
              title: "OCR fell back to tier 2",
              description: "3 pages need your eyes",
            })
          }
        >
          Warning
        </Button>
        <Button
          size="sm"
          variant="dangerGhost"
          onClick={() =>
            toast({
              tone: "danger",
              title: "Write parked",
              description: "UCPath did not confirm the read-back. This stays until you dismiss it.",
            })
          }
        >
          Danger
        </Button>
      </Row>
      <Row label="Tooltip">
        <Tooltip content="A hint, never the only place information lives.">
          <Button variant="ghost">Hover me</Button>
        </Tooltip>
      </Row>
      {/* Essential detail uses click disclosure so pointer, touch and keyboard can reach it. */}
      <Row label="Search">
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
      </Row>
      <Row label="Menus"><KitMenus /></Row>
      <Row label="Rows"><KitRows /></Row>
      <Row label="Popover">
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
      </Row>

      <Dialog open={sized !== null} onOpenChange={(open) => { if (!open) setSized(null); }}>
        <DialogContent size={sized ?? "md"} title={sized === "lg" ? "Start run" : "Add a note"} description={sized === "lg" ? "Separations · Workflow preview" : undefined}>
          <DialogBody className="flex flex-col gap-[var(--ds-space-cozy)]">
            <Field label="Note"><Input placeholder="Why this run was started" /></Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setSized(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => setSized(null)}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog} onOpenChange={setDialog}>
        <DialogContent
          title="Approve 12 records"
          description="They will be written to UCPath in one batch. Nothing is written until you confirm."
        >
          <DialogBody className="flex flex-col gap-[var(--ds-space-cozy)]">
            <Banner tone="warning" title="3 records came from a tier-2 OCR read">
              Verify the handwritten fields before approving.
            </Banner>
            <KeyValueList
              items={[
                { key: "Workflow", value: "Emergency Contact" },
                { key: "Source", value: "ec-batch-2026-07-25.pdf" },
                { key: "Records", value: "12" },
                { key: "Warnings", value: "3", tone: "warning" },
              ]}
            />
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDialog(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => setDialog(false)}>
              Approve 12
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={danger} onOpenChange={setDanger} destructive title="Delete this spreadsheet?"
        description="Its saved versions and column mapping are removed."
        confirmLabel="Delete spreadsheet" onConfirm={() => setDanger(false)} />
      <ConfirmDialog open={confirm} onOpenChange={setConfirm} title="Start a live run?"
        description="Relay will submit real transactions to UCPath for 3 people."
        confirmLabel="Start live run" onConfirm={() => setConfirm(false)} />

      <Drawer open={drawer} onOpenChange={setDrawer}>
        <DrawerContent title="Alvarez, Marisol" description="se-140211-9f3a · Separations">
          <div className="flex min-h-0 flex-1 flex-col gap-[var(--ds-space-cozy)] overflow-y-auto p-[var(--ds-space-cozy)]">
            <StatusPill status="waiting" age="12m" />
            <TimelineSteps steps={SAMPLE_STEPS} variant="full" />
            <Well className={dsText.nums}>12:04:41 ucpath → awaiting your decision</Well>
          </div>
        </DrawerContent>
      </Drawer>
    </Section>
  );
}

/** The four shapes of the one menu style: plain list, with icons, with sections, two-line items. */
function KitMenus() {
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

/** The one default row size: one-line row, two-line row and a table, all from the `--ds-row-*` tokens. */
function KitRows() {
  return <div className="grid w-[640px] max-w-full gap-4">
    <RunList title="One-line and two-line rows">
      <RunListRow title="One-line row"><Select aria-label="Version" value="v6" onChange={() => undefined} className="w-[76px]"><option value="v6">v6</option></Select></RunListRow>
      <RunListRow title="Two-line row" description="A grey line under the title."><Button variant="secondary">Action</Button></RunListRow>
      <RunListRow title="Two-line row with a switch" description="Controls are 28px."><Switch hideLabel label="Example" checked onCheckedChange={() => undefined} className="!min-h-0 !w-auto !py-0" /></RunListRow>
    </RunList>
    <div className="ds-table-list-frame"><table aria-label="Rows example"><thead><tr><th>Name</th><th>Source</th><th>Version</th></tr></thead>
      <tbody><tr><td>Contact roster</td><td>SharePoint</td><td>v6</td></tr><tr><td>I-9 tracker</td><td>Pinned</td><td>v3</td></tr></tbody></table></div>
  </div>;
}
