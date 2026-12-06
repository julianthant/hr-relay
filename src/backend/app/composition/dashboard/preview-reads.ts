import { readFileSync } from "node:fs";
import { systemIdFactory } from "../../../../rules/identity/identifiers.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { BackfillGapObservationSchema } from "../../../runs/notifications/backfill-gap.js";
import { createActivityPopulationService } from "../../../runs/queries/activity-population.js";
import { createFailureResolutionQuery } from "../../../runs/queries/failure-resolution.js";
import { createRunReadLaneReader } from "../../../runs/queries/item-attempt-history.js";
import { readRunPanel } from "../../../runs/queries/run-detail.js";
import { authoritySourceDatabaseIdentity } from "../../../storage/sqlite/database-identity.js";
import { createTransactionHistory } from "../../../storage/sqlite/transaction-history.js";
import { createSoloRequestIdentityCheckpoint } from "../../../transports/http/request-identity.js";
import type { DashboardApp } from "../../../transports/http/routes/api.js";
import { registerActivityRoutes } from "../../../transports/http/routes/activity.js";
import { registerNotificationRoutes } from "../../../transports/http/routes/notifications.js";
import { registerPreflightReadRoutes } from "../../../transports/http/routes/preflight-reads.js";
import { registerQueueReadRoutes } from "../../../transports/http/routes/queue-reads.js";
import { registerRunDetailRoutes } from "../../../transports/http/routes/run-detail.js";
import { registerShellEventRoute, registerShellReadRoutes } from "../../../transports/http/routes/shell-reads.js";
import { registerTrustRoutes } from "../../../transports/http/routes/trust.js";
import { createDashboardStreamHub } from "../../../transports/http/subscriptions/dashboard-stream.js";
import { projectWorkbookCompatibilityFromRepository } from "../../../workbooks/workbook-library-service.js";
import { DESCRIPTORS, SERVER_REGISTRY, descriptorSetHash } from "../../registries/workflow-registry.js";
import { composeDashboardReads } from "./dashboard-reads.js";
import { composeNotificationRoutes, createHistoryNotificationTarget, notificationDescriptors } from "./notification-wiring.js";
import { composePreviewPreflight } from "./preview-preflight.js";
import type { openPreviewStore } from "./preview-store.js";
import { createOperatorRunDetail, detailDescriptors } from "./run-detail.js";
import { PackageVersionSchema, type StartupCleanup } from "./runtime-contracts.js";
import { composeShellReads } from "./shell-reads.js";
import { foldOnlyTimeline, openMainThreadTimelineLog } from "./timeline-log-views.js";

type PreviewStore = Extract<ReturnType<typeof openPreviewStore>, { database: unknown }>;

const observerUnavailable = (): never => { throw new Error("preview-notification-observer-unavailable"); };

/** Mounts the installed dashboard's read routes over the seed store; no write, worker or credential owner is composed. */
export function mountPreviewReads(app: DashboardApp, store: PreviewStore, cleanups: StartupCleanup[]): void {
  const { database, admission, account } = store;
  const { stateRoot, artifactRoot, profileBinding: binding } = admission;
  const { authority } = database;
  const clock = systemClock;
  const appVersion = PackageVersionSchema.parse(JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8"))).version;
  const setHash = descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint));
  const descriptors = { resolve: (id: string) => SERVER_REGISTRY[id]?.descriptor };
  const reader = createRunReadLaneReader(database);
  const ledger = createTransactionHistory(authority);
  // The read-only connection cannot report its backup source, so every signed read uses the admitted profile's identity.
  const sourceIdentity = authoritySourceDatabaseIdentity({ kind: "profile", binding });
  const activityPopulation = createActivityPopulationService({ database, clock, descriptors, ledger, sourceIdentity });
  const { reports } = activityPopulation;
  const { projection, workerMembers, notificationReads } = composeDashboardReads({ database, history: database, reader, ledger, reports,
    clock, stateRoot, appVersion, setHash, binding, timeline: foldOnlyTimeline(authority.timelineEvents) });
  projection.rebuildFromAuthority();
  const health = projection.health();
  if (health.state === "degraded") throw new Error(`preview refused to start over a degraded projection: ${health.lastError ?? "unknown"}`);
  projection.rebuildFromTimeline();
  const actorLabel = () => account.name;
  const runDetail = createOperatorRunDetail({ stateRoot, projection, database, workerMembers, operatorName: () => account.timekeeper,
    timeline: openMainThreadTimelineLog(authority.timelineEvents, stateRoot, binding, close => cleanups.push(close)),
    runReader: reader, canonical: { reader, database, descriptors: detailDescriptors }, trust: retainedPreviewTrust(authority) });
  const notifications = composeNotificationRoutes({ database, clock, lifecycle: reader, descriptors: notificationDescriptors,
    assertCurrent: () => admission.assertProfileRuntime(), notificationReads,
    notificationObserver: { status: () => ({ state: "stopped", pending: 0 }), healthDueAt: observerUnavailable, observe: observerUnavailable,
      observeSources: observerUnavailable, onStatusChange: observerUnavailable, stop: observerUnavailable },
    notificationTarget: createHistoryNotificationTarget(database, reader, notificationDescriptors),
  });
  const preflight = composePreviewPreflight({ database, clock, ids: systemIdFactory, stateRoot, artifactRoot, setHash });
  const { routes } = composeShellReads({ database, sourceIdentity, projection, clock, actorLabel, appVersion, descriptorSetHash: setHash,
    workbookCompatibility: workflows => projectWorkbookCompatibilityFromRepository(authority.workbooks, workflows),
    preflightReport: preflight.dashboard,
  });
  const hub = createDashboardStreamHub({ projection, clock, notificationList: notifications.streamList,
    // The route failure mapper loads the browser owners the preview may not reach; a refused panel reads as failed.
    runPanels: { read: (runId, signal) => readRunPanel(runDetail, runId, signal), describeRefusal: () => { throw new Error("preview-run-panel-refusal-undescribed"); } },
    backfillGaps: { detected: async input => ({ published: false, gap: BackfillGapObservationSchema.parse(input) }) },
  });
  cleanups.push(() => hub.close());
  const identity = createSoloRequestIdentityCheckpoint({ id: "local-operator", label: actorLabel() });
  app.use("*", (c, next) => { c.set("requestActorId", identity.identify(c.req.raw)); return next(); });
  registerQueueReadRoutes(app, { queue: { day: (day, request) => projection.servedDashboardDay(day, { signal: request.signal }) } });
  registerRunDetailRoutes(app, { runDetail });
  registerTrustRoutes(app, { runDetail });
  registerNotificationRoutes(app, { notifications });
  registerShellReadRoutes(app, routes);
  registerShellEventRoute(app, { hub });
  registerPreflightReadRoutes(app, { preflight });
  registerActivityRoutes(app, { activityPopulation, activity: reports });
}

// The seed's retained receipts only; the preview derives none.
function retainedPreviewTrust(authority: PreviewStore["database"]["authority"]) {
  const failures = createFailureResolutionQuery(authority);
  return {
    getFailure: failures.getFailure,
    failureResolution: failures,
    countFailuresByFingerprint: authority.failures.countByFingerprint,
    receiptAvailable: (id: string) => authority.evidenceReceipts.findByRun(id) !== undefined,
    ensureReceipt: (id: string) => {
      const receipt = authority.evidenceReceipts.findByRun(id);
      if (receipt === undefined) throw new Error("preview-run-receipt-missing");
      return receipt;
    },
  };
}
