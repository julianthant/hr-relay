import "./mac-window.css";
import { ChevronLeft, ChevronRight, PanelLeft, type LucideIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { IconButton, Tooltip } from "../../ds/ui.js";
import { SIDEBAR_TOGGLE_ID, useHistorySteps, useSidebarPeek } from "./mac-window-model.js";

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
