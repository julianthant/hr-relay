import { workflowProfileHold } from "../../../runs/start/preflight-scope.js";
import { randomBytes } from "node:crypto";
import { SETTINGS_SCHEMA_HASH } from "../../../../models/config/settings.js";
import type { RunQueueProjection } from "../../../runs/projections/run-queue-projection.js";
import { laneAuthorityMeta, laneWorkbookCompatibility, type BootstrapQueryDeps } from "../../../runs/queries/bootstrap.js";
import { createDailyRecordsReader } from "../../../runs/queries/daily-records.js";
import { createCalendarQuery } from "../../../runs/queries/calendar.js";
import { createAuthorityCrossDateSearchService, storedSearchQueuedTitle } from "../../../runs/queries/search.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import type { ShellRouteDeps } from "../../../transports/http/routes/shell-types.js";
import { runtimeProfile } from "../../config/runtime-isolation.js";
import { listedWorkflowModules, DASHBOARD_CATALOG_MODULES, READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";
import { WORKFLOW_RECORDS } from "../../registries/workflow-descriptors.js";

export function listedWorkflow(descriptor: (typeof READABLE_WORKFLOW_MODULES)[number]["descriptor"], profile = runtimeProfile) {
  return (descriptor.id !== "onbase-import" || profile === "development") && workflowProfileHold(descriptor, true, profile) === undefined;
}

export const searchDescriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };
export const registeredWorkflows = READABLE_WORKFLOW_MODULES.map(module => module.descriptor.id);

export const dailyRecordsLabels = Object.freeze(Object.fromEntries(READABLE_WORKFLOW_MODULES.map(({ descriptor }) => [descriptor.id, descriptor.label])));

export type ShellReadInput = Pick<BootstrapQueryDeps,
  "appVersion" | "actorLabel" | "clock" | "descriptorSetHash" | "preflightReport" | "workbookCompatibility">
  & { readLanes?: DashboardReadLanes; projection: Pick<RunQueueProjection, "runFold" | "generation">; database: AuthorityDatabase; sourceIdentity: string };

export function composeShellReads(input: ShellReadInput, cursorSigningKey: Uint8Array = randomBytes(32),
  lane?: Pick<ShellRouteDeps, "searchPage" | "dailyRecords"> & { calendar: NonNullable<ShellRouteDeps["calendar"]> }) {
  const { database, clock, sourceIdentity } = input;
  const search = createAuthorityCrossDateSearchService({ database, sourceIdentity, clock, cursorSigningKey, descriptors: searchDescriptors, registeredWorkflows,
    queuedTitle: runId => storedSearchQueuedTitle(database, runId) });
  const bootstrap: BootstrapQueryDeps = { appVersion: input.appVersion, actorLabel: input.actorLabel, clock,
    modules: listedWorkflowModules(DASHBOARD_CATALOG_MODULES, runtimeProfile).filter(({ descriptor }) => listedWorkflow(descriptor)),
    descriptorSetHash: input.descriptorSetHash, settingsSchemaHash: SETTINGS_SCHEMA_HASH,
    preflightReport: input.preflightReport, projection: input.projection,
    authorityMeta: input.readLanes === undefined ? () => database.getMeta() : laneAuthorityMeta(input.readLanes),
    workbookCompatibility: input.readLanes === undefined ? input.workbookCompatibility : laneWorkbookCompatibility(input.readLanes) };
  const dailyRecords = lane?.dailyRecords ?? createDailyRecordsReader({ database, clock, sourceIdentity,
    personKey: Buffer.from(cursorSigningKey).toString("hex"), labels: dailyRecordsLabels, records: WORKFLOW_RECORDS });
  return { routes: { bootstrap, search, dailyRecords, calendar: lane?.calendar ?? createCalendarQuery(database.dashboard, clock),
    ...(lane?.searchPage === undefined ? {} : { searchPage: lane.searchPage }) }, sourceIdentity };
}
