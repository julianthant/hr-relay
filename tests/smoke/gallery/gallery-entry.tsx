import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import "./gallery.css";
import "../../../src/dashboard/ds/theme/hub-theme.css";
import "../../../src/dashboard/surfaces/shell/permanent-shell.css";
import { CATALOGUE } from "../../support/helpers/dashboard/smoke/stories/catalogue.js";
import { DIALOG_REFERENCE_ENTRIES } from "../../support/helpers/dashboard/smoke/stories/dialog-reference-stories.js";
import { RULE_PROBE_ENTRIES } from "../../support/helpers/dashboard/smoke/stories/rule-probe-stories.js";
import { panel } from "../../support/helpers/dashboard/smoke/stories/run-panel-host.js";
import { storyOf } from "../../support/helpers/dashboard/smoke/story-catalogue.js";

const container = document.getElementById("root");
if (container === null) throw new Error("the gallery page requires a #root element");
const MOUNTABLE = [...CATALOGUE, ...RULE_PROBE_ENTRIES, ...DIALOG_REFERENCE_ENTRIES];
let root: Root | undefined;

type Mount = { story: string } | { labels: string[]; active: number };

Reflect.set(window, "mount", (input: Mount) => {
  const mounted = "story" in input ? storyOf(MOUNTABLE, input.story) : panel("Running timeline", {
    steps: [],
    timeline: input.labels.map((label, index) => ({
      id: label, label, substeps: [],
      state: index === input.active ? "active" : index < input.active ? "completed" : "pending",
      durationLabel: index < input.active ? "14s" : undefined,
    })),
  });
  root ??= createRoot(container);
  const target = root;
  flushSync(() => { target.render(mounted.render()); });
});
Reflect.set(window, "unmount", () => {
  root?.unmount();
  root = undefined;
});
