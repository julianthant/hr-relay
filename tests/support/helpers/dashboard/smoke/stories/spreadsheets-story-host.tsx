import { createServedClock } from "../../../../../../src/dashboard/state/served-clock.js";
import { peopleRecordsFixture } from "../../../../fixtures/dashboard/daily-records-people-fixture.js";
import { dailyRecordsFixture, longNameRecordsFixture, RECORDS_FUTURE, RECORDS_STALE, RECORDS_UNREADABLE } from "../../../../fixtures/dashboard/daily-records-fixture.js";
import { DashboardAccessContext } from "../../../../../../src/dashboard/state/client-context-model.js";
import { ServedClockContext, type ServedClock } from "../../../../../../src/dashboard/state/served-clock.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { DailyRecords } from "../../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js";
import { SheetsV2 } from "../../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js";
import { sheetsStoryServer, type SheetsStoryServer } from "../../../../fixtures/dashboard/spreadsheets-story-fixtures.js";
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

export type RecordsState = "exporting" | "export-stale" | "export-unreadable" | "today-empty" | "period-empty"
  | "retrying" | "loading" | "loaded" | "light" | "empty" | "no-match" | "failed" | "unreadable" | "paged"
  | "stale" | "export-failed" | "future-date" | "long-names" | "people" | "row-open" | "search" | "search-none";

const PEOPLE_STATES: ReadonlySet<RecordsState> = new Set(["people", "row-open", "search", "search-none"]);

function recordsResult(state: RecordsState, query: Parameters<typeof dailyRecordsFixture>[0]) {
  if (state === "long-names") return longNameRecordsFixture(query);
  if (PEOPLE_STATES.has(state)) return peopleRecordsFixture(query);
  if (state === "today-empty" || state === "period-empty") return dailyRecordsFixture(query, "no-match");
  const population = state === "empty" || (state === "no-match" && query.outcome === "failed") ? state : "records";
  const records = dailyRecordsFixture(query, population);
  return state === "future-date" ? { ...records, today: "2026-12-22" } : records;
}

export function renderRecords(state: RecordsState) {
  const server = sheetsStoryServer();
  let reads = 0;
  return <SpreadsheetsHost records clock={createServedClock("2026-12-21T20:00:00Z")} theme={state === "light" ? "light" : undefined}
    server={{ ...server, client: { ...server.client, dailyRecords: async query => {
    reads += 1;
    if (state === "failed" || (state === "retrying" && reads === 2)) throw new Error("Synthetic records read refusal");
    if (state === "loading" || (state === "retrying" && reads > 2)) return new Promise<never>(() => {});
    if (state === "unreadable" && query.workflow !== undefined) throw RECORDS_UNREADABLE;
    if (state === "stale" && query.offset === 100) throw RECORDS_STALE;
    if (query.to > "2026-12-21") throw RECORDS_FUTURE;
    return recordsResult(state, query);
  }, exportDailyRecords: async () => {
    if (state === "exporting") return new Promise<never>(() => {});
    if (state === "export-stale") throw RECORDS_STALE;
    if (state === "export-unreadable") throw RECORDS_UNREADABLE;
    throw new Error("Synthetic download refusal");
  } } }} />;
}
