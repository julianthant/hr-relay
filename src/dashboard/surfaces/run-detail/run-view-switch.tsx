import { CircleAlert } from "lucide-react";
import { IconButton } from "../../ds/ui.js";
import { LogActionButton } from "./logs/log-action-button.js";
import { keepPanelFocus, OTHER_VIEW, type RunViewControls } from "./run-view-model.js";

export function RunViewSwitch({ view, covered, onView, onDecision }: RunViewControls) {
  const { view: other, label, Icon } = OTHER_VIEW[view];
  return <>
    {onDecision && <LogActionButton ref={keepPanelFocus} variant="ghost" label="Open decision" disabled={covered} icon={<CircleAlert aria-hidden className="size-4" />} onClick={onDecision} />}
    <IconButton size="md" label={label} disabled={covered} icon={<Icon aria-hidden className="size-4" />} onClick={() => onView(other)} />
  </>;
}
