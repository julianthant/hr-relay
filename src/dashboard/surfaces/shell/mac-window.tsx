import "./mac-window.css";
import { ChevronDown, ChevronLeft, ChevronRight, PanelLeft, type LucideIcon } from "lucide-react";
import { useMemo, type ComponentProps, type ReactNode } from "react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger, IconButton, Tooltip,
} from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import type { QueueStatus } from "../shared/status/status-model.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { SIDEBAR_TOGGLE_ID, useHistorySteps, useSidebarPeek } from "./mac-window-model.js";
import { statusCount, workflowStatusCounts, type WorkflowCountWire } from "./shell-model.js";
import { workflowNavigationGroups } from "./workflow-rail-model.js";

type RailButtonProps = { label: string; icon: LucideIcon; side?: "right" | "bottom" } & Omit<ComponentProps<typeof IconButton>, "label" | "icon">;

export function RailButton({ label, icon: Icon, side = "right", ...button }: RailButtonProps) {
  return <Tooltip side={side} content={label}><IconButton {...button} variant="ghost" size="sm" label={label} title="" icon={<Icon aria-hidden className="size-4" />} /></Tooltip>;
}

function MacWindowHistory() {
  const { back, forward, goBack, goForward } = useHistorySteps();
  return <div className="window-history">
    <RailButton side="bottom" label="Back" icon={ChevronLeft} disabled={!back} onClick={goBack} />
    <RailButton side="bottom" label="Forward" icon={ChevronRight} disabled={!forward} onClick={goForward} />
  </div>;
}

export function MacSidebar({ hidden, onHide, bell, children }: { hidden: boolean; onHide: (hidden: boolean) => void; bell: ReactNode; children: ReactNode }) {
  const { peeking, peek, onPointerLeave } = useSidebarPeek();
  const pin = () => {
    peek(false);
    onHide(!hidden);
  };
  return <>
    <div role="group" aria-label="Window" className="window-controls" data-sidebar-hidden={hidden || undefined}>
      <RailButton id={SIDEBAR_TOGGLE_ID} side="bottom" label={hidden ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!hidden} onClick={pin} icon={PanelLeft} />
      <MacWindowHistory />
      {hidden && bell}
    </div>
    <div className="window-sidebar" data-hidden={hidden || undefined} data-peek={hidden && peeking || undefined}
      onPointerEnter={() => peek(hidden)} onPointerLeave={onPointerLeave} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) peek(false); }}>
      {hidden && <button type="button" className="window-edge" aria-label="Show sidebar" aria-expanded={peeking} onFocus={() => peek(true)} onClick={() => peek(true)} />}
      {children}
    </div>
  </>;
}

const OPERATOR_STATUSES: readonly QueueStatus[] = ["awaiting-approval", "blocked"];

function needsYou(counts: readonly WorkflowCountWire[], id: string): boolean {
  const statuses = workflowStatusCounts(counts, id);
  return OPERATOR_STATUSES.some(status => statusCount(statuses, status) > 0);
}

export function WorkflowMenu({ label, workflows, counts, active, onSelect }: Readonly<{
  label: string; workflows: readonly WorkflowCatalogEntry[]; counts: readonly WorkflowCountWire[] | undefined; active: string; onSelect: (id: string) => void;
}>) {
  const groups = useMemo(() => workflowNavigationGroups(workflows), [workflows]);
  return <DropdownMenu>
    <Tooltip side="bottom" content={label}><DropdownMenuTrigger asChild>
      <button type="button" className={`workflow-menu-trigger ${dsFocus}`}><span className="truncate">{label}</span><ChevronDown aria-hidden /></button>
    </DropdownMenuTrigger></Tooltip>
    <DropdownMenuContent aria-label="Workflows" align="start" className="workflow-menu">
      <DropdownMenuRadioGroup value={active} onValueChange={onSelect}>
        {groups.map(group => <DropdownMenuGroup key={group.label}>
          <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
          {group.entries.flatMap(node => [node, ...node.members]).map(({ entry }) => <DropdownMenuRadioItem key={entry.id} value={entry.id} closeOnClick>
            <span className="truncate">{entry.label}</span>
            {needsYou(counts ?? [], entry.id) && <><span aria-hidden className="workflow-menu-mark" /><span className="sr-only">, needs you</span></>}
          </DropdownMenuRadioItem>)}
        </DropdownMenuGroup>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}
