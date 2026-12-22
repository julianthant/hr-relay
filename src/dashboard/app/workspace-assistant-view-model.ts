import type { AssistantView } from "../surfaces/assistant/assistant-origin-model.js";
import type { ActiveTakeover, AppRouteState } from "./navigation/url-state.js";

type ViewInput = Readonly<{
  takeover: ActiveTakeover;
  route: Pick<AppRouteState, "settings" | "run" | "section">;
  dayValid: boolean;
  logShown: boolean;
  aside: Readonly<{ active: boolean; drawn: boolean; checks: boolean }>;
}>;

function takeoverView(takeover: Exclude<ActiveTakeover, "none">, settings: string | undefined): AssistantView {
  switch (takeover) {
    case "settings": return settings === "spreadsheets" ? "spreadsheets" : "other";
    case "activity": return "analytics";
    case "explore": return "explorer";
    case "intake": return "intake";
    case "archive": return "other";
  }
}

export function assistantViewOf({ takeover, route, dayValid, logShown, aside }: ViewInput): AssistantView {
  if (takeover !== "none") return takeoverView(takeover, route.settings);
  if (aside.active || aside.drawn) return aside.active && aside.checks ? "run-checks" : "run-dialog";
  if (!dayValid) return "invalid-day";
  if (route.run === undefined) return "queue";
  if (!logShown) return "unavailable-run";
  return route.section === "review" ? "records" : "run-logs";
}
