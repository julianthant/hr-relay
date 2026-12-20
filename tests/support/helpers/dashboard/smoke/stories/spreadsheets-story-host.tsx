import { DashboardAccessContext } from "../../../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { SheetsV2 } from "../../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js";
import type { SheetsStoryServer } from "../../../../fixtures/dashboard/spreadsheets-story-fixtures.js";
import { StoryFrame } from "./story-frame.js";

export function SpreadsheetsHost({ server, sample = false }: { server: SheetsStoryServer; sample?: boolean }) {
  return <StoryFrame><DashboardClientProvider client={server.client}><main className="min-h-0 flex-1 overflow-y-auto px-8 py-6">
    <DashboardAccessContext.Provider value={sample ? "sample" : "installed"}><SheetsV2 /></DashboardAccessContext.Provider>
  </main></DashboardClientProvider></StoryFrame>;
}
