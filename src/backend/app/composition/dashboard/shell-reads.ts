import { randomBytes } from "node:crypto";
import { SETTINGS_SCHEMA_HASH } from "../../../../models/config/settings.js";
import type { RunQueueProjection } from "../../../runs/projections/run-queue-projection.js";
import { laneAuthorityMeta, type BootstrapQueryDeps } from "../../../runs/queries/bootstrap.js";
import { createCalendarQuery } from "../../../runs/queries/calendar.js";
import { createAuthorityCrossDateSearchService, storedSearchQueuedTitle } from "../../../runs/queries/search.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import type { ShellRouteDeps } from "../../../transports/http/routes/shell-types.js";
import { DASHBOARD_CATALOG_MODULES, READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";

export const searchDescriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };
export const registeredWorkflows = READABLE_WORKFLOW_MODULES.map(module => module.descriptor.id);

export type ShellReadInput = Pick<BootstrapQueryDeps,
  "appVersion" | "actorLabel" | "clock" | "descriptorSetHash" | "preflightReport" | "workbookCompatibility">
  & { readLanes?: DashboardReadLanes; projection: Pick<RunQueueProjection, "runFold" | "generation">; database: AuthorityDatabase };

/** Shell bootstrap, search and calendar reads; the lane serves calendar and search pages when the installed dashboard has one. */
export function composeShellReads(input: ShellReadInput, cursorSigningKey: Uint8Array = randomBytes(32),
  lane?: Pick<ShellRouteDeps, "searchPage"> & { calendar: NonNullable<ShellRouteDeps["calendar"]> }) {
  const { database, clock } = input;
  const sourceIdentity = database.getSourceDatabaseIdentity();
  const search = createAuthorityCrossDateSearchService({ database, sourceIdentity, clock, cursorSigningKey, descriptors: searchDescriptors, registeredWorkflows,
    queuedTitle: runId => storedSearchQueuedTitle(database, runId) });
  const bootstrap: BootstrapQueryDeps = { appVersion: input.appVersion, actorLabel: input.actorLabel, clock,
    modules: DASHBOARD_CATALOG_MODULES, descriptorSetHash: input.descriptorSetHash, settingsSchemaHash: SETTINGS_SCHEMA_HASH,
    preflightReport: input.preflightReport, projection: input.projection,
    authorityMeta: input.readLanes === undefined ? () => database.getMeta() : laneAuthorityMeta(input.readLanes),
    workbookCompatibility: input.workbookCompatibility };
  return { routes: { bootstrap, search, calendar: lane?.calendar ?? createCalendarQuery(database, clock),
    ...(lane?.searchPage === undefined ? {} : { searchPage: lane.searchPage }) }, sourceIdentity };
}
