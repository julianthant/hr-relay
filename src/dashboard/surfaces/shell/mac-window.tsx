import "./mac-window.css";
import { ChevronLeft, ChevronRight, PanelLeft } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { PageRowContext } from "../../ds/primitives/page-row-model.js";
import { inMacWindow, useHistorySteps } from "./mac-window-model.js";
import { RailButton } from "./rail-button.js";
import type { RailCollapse } from "./workflow-rail-model.js";

type MacWindowProps = Readonly<{ collapse: RailCollapse; railCovered: boolean; children: ReactNode }>;

function HistoryButtons() {
  const { back, forward, goBack, goForward } = useHistorySteps();
  return <div className="window-row-history">
    <RailButton side="bottom" label="Back" icon={ChevronLeft} disabled={!back} onClick={goBack} />
    <RailButton side="bottom" label="Forward" icon={ChevronRight} disabled={!forward} onClick={goForward} />
  </div>;
}

function WindowRow({ collapse: [collapsed, setCollapsed], railCovered, children }: MacWindowProps) {
  const [title, setTitle] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const row = useMemo(() => ({ title, actions }), [title, actions]);
  return <PageRowContext.Provider value={row}>
    <header aria-label="Window" className="window-row" data-covered={railCovered || undefined} data-collapsed={collapsed && !railCovered || undefined}>
      <div className="window-row-rail">
        <RailButton side="bottom" label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!collapsed} disabled={railCovered} onClick={() => setCollapsed(!collapsed)} icon={PanelLeft} />
        <HistoryButtons />
      </div>
      <div className="window-row-page">
        <div ref={setTitle} className="window-row-title" />
        <div ref={setActions} className="window-row-actions" />
      </div>
    </header>
    {children}
  </PageRowContext.Provider>;
}

export function MacWindow(props: MacWindowProps) {
  return inMacWindow() ? <WindowRow {...props} /> : props.children;
}
