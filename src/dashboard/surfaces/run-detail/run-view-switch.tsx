import { IconButton } from "../../ds/ui.js";
import { OTHER_VIEW, type RunViewControls } from "./run-view-model.js";

export function RunViewSwitch({ view, covered, onView }: RunViewControls) {
  const { view: other, label, Icon } = OTHER_VIEW[view];
  return <IconButton size="md" label={label} disabled={covered} icon={<Icon aria-hidden className="size-4" />} onClick={() => onView(other)} />;
}
