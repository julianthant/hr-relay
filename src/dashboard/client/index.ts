import type { DashboardErrorReport } from "../../models/events/debug-report.js";
import { createFailureReporter, createReportSender, reportMethodFailures } from "./client-failure-reports.js";
import { createDashboardCommands, type DashboardCommands } from "./commands.js";
import { createDuoSetupClient, type DuoSetupClient } from "./duo-setup-client.js";
import { DashboardClientError } from "./errors.js";
import { createProfileClient, type ProfileClient } from "./profile-client.js";
import { ProfileSession } from "./profile-session.js";
import { createDashboardQueries, type DashboardQueries } from "./queries.js";
import { invalidatePreflightReadiness } from "./queries/preflight-state.js";
import { createResourceClient, type ResourceClient } from "./resource-client.js";
import { withDayStreamPrestart } from "./subscriptions/day-stream-prestart.js";
import { subscribeDashboardDay, type DashboardDaySubscription, type DashboardDaySubscriptionDeps } from "./subscriptions/subscription.js";
import { createDashboardTransport, type DashboardTransportFailure, type FetchLike } from "./transport.js";
import { withUnslottedReads } from "./unslotted-reads.js";

export type { ApplicationLifecycle } from "../../models/dashboard/application-lifecycle.js";
export { DashboardClientError };
export { applyDashboardDayPatch } from "./queries/day-state.js";
export type { SubscriptionState } from "./subscriptions/subscription.js";
export { createRowStore, type RowStore, type RowStoreWriter } from "./subscriptions/row-store.js";
export type { OperatorXlsxClientDownload } from "./commands.js";
export type { OperatorXlsxExportRequest } from "../../models/dashboard/xlsx-export.js";
export type {
  CrossDateSearchPage,
  CrossDateSearchQuery,
  CrossDateSearchQueryInput,
} from "../../models/dashboard/search.js";
export type { NotificationQueries } from "./queries/notification-queries.js";
export type { RerunQueries } from "./queries/rerun-queries.js";
export { StartPlanRefusalError } from "./commands/start-commands.js";
export { sameDailyRecordsSelection } from "./queries/daily-records-queries.js";
export type { DailyRecordsExportRequest } from "../../models/dashboard/daily-records.js";
export type { SelectionDownload } from "./queries/selection-download.js";
export type { WorkbookLibraryQueries } from "./queries/workbook-library-queries.js";
export { unslottedReads } from "./unslotted-reads.js";
export type { AssistantQueries } from "./queries/assistant-queries.js";
export type { AssistantModelPreferenceView, AssistantM1Request } from "../../models/dashboard/assistant.js";

export interface DashboardClient extends DashboardQueries, DashboardCommands, ProfileClient, DuoSetupClient, ResourceClient {
  reportError(report: DashboardErrorReport): Promise<void>;
  subscribeDay(
    input: Omit<DashboardDaySubscriptionDeps, "transport">,
  ): DashboardDaySubscription;
}

type DashboardClientInput = Readonly<{
  baseUrl: string;
  fetchImpl?: FetchLike;
  surface?: () => string;
  runId?: () => DashboardErrorReport["runId"];
  prestartDay?: () => string | undefined;
}>;

export function createDashboardClient(input: DashboardClientInput): DashboardClient {
  const origin = new URL(input.baseUrl).origin;
  const session = new ProfileSession(typeof window !== "undefined" && window.location?.origin === origin ? window : undefined);
  const { surface } = input;
  const reportFailure = surface === undefined ? undefined
    : createFailureReporter(session, surface, report => client.reportError(report));
  const transportInput = { ...input, profileHeaders: (path: string) => session.headers(path), captureProfileSessionStale: () => session.captureStale(),
    ...(reportFailure === undefined ? {} : { onFailure: (failure: DashboardTransportFailure): void => reportFailure(failure) }) };
  const transport = withDayStreamPrestart(createDashboardTransport(transportInput), input.prestartDay);
  const commands = createDashboardCommands(transport);
  const client: DashboardClient = {
    ...createResourceClient(transport, session, origin),
    ...createProfileClient(transport, session),
    ...createDuoSetupClient(transport, session),
    reportError: createReportSender(transport, session, input.runId),
    ...createDashboardQueries(transport),
    ...commands,
    async applySettings(request: unknown) {
      try { return await commands.applySettings(request); }
      finally { invalidatePreflightReadiness(client); }
    },
    async executeCommand(request: unknown) {
      try { return await commands.executeCommand(request); }
      finally { invalidatePreflightReadiness(client); }
    },
    subscribeDay: subscription => subscribeDashboardDay({ ...subscription, transport }),
  };
  if (reportFailure !== undefined) reportMethodFailures(client, reportFailure);
  return withUnslottedReads(Object.freeze(client), transportInput);
}
