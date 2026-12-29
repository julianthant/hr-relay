import { Button, SegmentedChoice } from "../../ds/ui.js";
import { RUN_VIEWS, type RunView } from "./run-view-model.js";

export function RunViewSwitch({ view, onView, onDecision }: { view: RunView; onView: (view: RunView) => void; onDecision?: () => void }) {
  return <div className="flex shrink-0 items-center justify-between gap-3 border-b border-ui-stroke px-4 py-1.5">
    <SegmentedChoice label="Run view" hideLabel value={view} options={RUN_VIEWS} onChange={onView} />
    {view === "data" && onDecision && <Button size="sm" variant="ghost" onClick={onDecision}>Open decision</Button>}
  </div>;
}
