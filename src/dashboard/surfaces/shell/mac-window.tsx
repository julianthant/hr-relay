import "./mac-window.css";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useHistorySteps } from "./mac-window-model.js";
import { RailButton } from "./rail-button.js";

export function MacWindowControls({ children }: { children: ReactNode }) {
  const { back, forward, goBack, goForward } = useHistorySteps();
  return <div role="group" aria-label="Window" className="window-controls">
    {children}
    <div className="window-history">
      <RailButton side="bottom" label="Back" icon={ChevronLeft} disabled={!back} onClick={goBack} />
      <RailButton side="bottom" label="Forward" icon={ChevronRight} disabled={!forward} onClick={goForward} />
    </div>
  </div>;
}
