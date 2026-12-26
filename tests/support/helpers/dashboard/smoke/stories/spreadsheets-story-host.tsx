import { DashboardAccessContext } from "../../../../../../src/dashboard/state/client-context-model.js";
import { ServedClockContext, type ServedClock } from "../../../../../../src/dashboard/state/served-clock.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { DailyRecords } from "../../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js";
import { SheetsV2 } from "../../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js";
import type { SheetsStoryServer } from "../../../../fixtures/dashboard/spreadsheets-story-fixtures.js";
import { StoryFrame } from "./story-frame.js";

export function SpreadsheetsHost({ server, records = false, sample = false, unavailable = false, narrow = false, theme, clock }: {
  server: SheetsStoryServer; records?: boolean; sample?: boolean; unavailable?: boolean; narrow?: boolean; theme?: "light" | "dark"; clock?: ServedClock;
}) {
  const width = narrow ? { maxWidth: 600 } : undefined;
  return <StoryFrame theme={theme}><DashboardClientProvider client={server.client}><main className="min-h-0 flex-1 overflow-y-auto px-8 py-[var(--ds-space-page)]" style={width}>
    <DashboardAccessContext.Provider value={unavailable ? "unavailable" : sample ? "sample" : "installed"}>
      <ServedClockContext.Provider value={clock}>{records ? <DailyRecords onOpenRun={() => undefined} /> : <SheetsV2 />}</ServedClockContext.Provider>
    </DashboardAccessContext.Provider>
  </main></DashboardClientProvider></StoryFrame>;
}
