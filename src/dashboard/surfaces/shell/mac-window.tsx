import "./mac-window.css";
import { ChevronLeft, ChevronRight, PanelLeft } from "lucide-react";
import type { ReactNode } from "react";
import { useHistorySteps, useSidebarPeek } from "./mac-window-model.js";
import { RailButton } from "./rail-button.js";

export function MacWindowHistory() {
  const { back, forward, goBack, goForward } = useHistorySteps();
  return <div className="window-history">
    <RailButton side="bottom" label="Back" icon={ChevronLeft} disabled={!back} onClick={goBack} />
    <RailButton side="bottom" label="Forward" icon={ChevronRight} disabled={!forward} onClick={goForward} />
  </div>;
}

export function MacSidebar({ hidden, onHide, bell, children }: { hidden: boolean; onHide: (hidden: boolean) => void; bell: ReactNode; children: ReactNode }) {
  const [peeking, peek] = useSidebarPeek();
  const pin = () => {
    peek(false);
    onHide(!hidden);
  };
  return <>
    <div role="group" aria-label="Window" className="window-controls" data-sidebar-hidden={hidden || undefined}>
      <RailButton side="bottom" label={hidden ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!hidden} onClick={pin} icon={PanelLeft} />
      <MacWindowHistory />
      {hidden && bell}
    </div>
    <div className="window-sidebar" data-hidden={hidden || undefined} data-peek={hidden && peeking || undefined}
      onPointerEnter={() => peek(hidden)} onPointerLeave={() => peek(false)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) peek(false); }}>
      {hidden && <button type="button" className="window-edge" aria-label="Show sidebar" onFocus={() => peek(true)} />}
      {children}
    </div>
  </>;
}
