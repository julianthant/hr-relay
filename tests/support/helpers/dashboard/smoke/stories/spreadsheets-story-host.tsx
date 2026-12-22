import { DashboardAccessContext } from "../../../../../../src/dashboard/state/client-context-model.js";
import { ServedClockContext, type ServedClock } from "../../../../../../src/dashboard/state/served-clock.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { SheetsV2 } from "../../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js";
import type { SheetsStoryServer } from "../../../../fixtures/dashboard/spreadsheets-story-fixtures.js";
import { PageTagContext } from "../../../../../../src/dashboard/ds/primitives/page-notice-model.js";
import { ReadOnlyTag } from "../../../../../../src/dashboard/ds/ui.js";
import { StoryFrame } from "./story-frame.js";

export function SpreadsheetsHost({ server, sample = false, theme, clock }: {
  server: SheetsStoryServer; sample?: boolean; theme?: "light" | "dark"; clock?: ServedClock;
}) {
  return <StoryFrame theme={theme}><DashboardClientProvider client={server.client}><main className="min-h-0 flex-1 overflow-y-auto px-8 py-[var(--ds-space-page)]">
    <DashboardAccessContext.Provider value={sample ? "sample" : "installed"}>
      <PageTagContext.Provider value={sample && <ReadOnlyTag />}><ServedClockContext.Provider value={clock}><SheetsV2 /></ServedClockContext.Provider></PageTagContext.Provider>
    </DashboardAccessContext.Provider>
  </main></DashboardClientProvider></StoryFrame>;
}
