import type { DailyRecordsReader } from "../../../runs/queries/daily-records.js";
import type { BootstrapQueryDeps } from "../../../runs/queries/bootstrap.js";
import type { CrossDateSearchQueryService } from "../../../runs/queries/search.js";
import type { OperatorXlsxExportService } from "../../../runs/exports/operator-xlsx-export-service.js";
import type { DashboardStreamHub } from "../subscriptions/dashboard-stream.js";
import type { CalendarQuery, CalendarWire } from "../../../../models/dashboard/calendar.js";
import type { ApplicationLifecycle, QuitCheck } from "../../../../models/dashboard/application-lifecycle.js";
import type { CrossDateSearchQuery } from "../../../../models/dashboard/search.js";
import type { DebugEventEmitter } from "../../../logs/debug-events.js";

export interface ShellRouteDeps {
  readonly applicationLifecycle?: {
    readonly snapshot: (signal?: AbortSignal) => Promise<ApplicationLifecycle>;
    readonly quitCheck: (signal?: AbortSignal) => Promise<QuitCheck>;
  };
  readonly debugEvents?: DebugEventEmitter;
  readonly calendar?: { read(query: CalendarQuery, signal?: AbortSignal): CalendarWire | Promise<string> };
  readonly dailyRecords?: DailyRecordsReader;
  readonly bootstrap: BootstrapQueryDeps;
  readonly search: CrossDateSearchQueryService;
  readonly searchPage?: (query: CrossDateSearchQuery, signal?: AbortSignal) => Promise<string>;
  readonly searchMetadataExports?: { export(input: unknown, signal?: AbortSignal): Response | Promise<Response> };
  readonly xlsxExports?: OperatorXlsxExportService;
  readonly hub: DashboardStreamHub;
}
