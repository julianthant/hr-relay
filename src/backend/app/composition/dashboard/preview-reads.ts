import { readFileSync } from "node:fs";
import { systemIdFactory } from "../../../../rules/identity/identifiers.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { createFailureResolutionQuery } from "../../../runs/queries/failure-resolution.js";
import { BackfillGapObservationSchema } from "../../../runs/notifications/backfill-gap.js";
import { readRunPanel } from "../../../runs/queries/run-detail.js";
import { createSoloRequestIdentityCheckpoint } from "../../../transports/http/request-identity.js";
import type { DashboardApp } from "../../../transports/http/routes/api.js";
import { registerActivityRoutes } from "../../../transports/http/routes/activity.js";
import { registerNotificationRoutes } from "../../../transports/http/routes/notifications.js";
import { registerQueueReadRoutes } from "../../../transports/http/routes/queue.js";
import { registerRunDetailRoutes } from "../../../transports/http/routes/run-detail.js";
import { registerShellEventRoute, registerShellReadRoutes } from "../../../transports/http/routes/shell.js";
import { registerPreflightReadRoutes } from "../../../transports/http/routes/settings-preflight.js";
import { createDashboardStreamHub } from "../../../transports/http/subscriptions/dashboard-stream.js";
import { projectWorkbookCompatibilityFromRepository } from "../../../workbooks/workbook-library-service.js";
import { DESCRIPTORS, SERVER_REGISTRY, descriptorSetHash } from "../../registries/workflow-registry.js";
import { composeDashboardReads } from "./dashboard-reads.js";
import { composeNotificationRoutes, createHistoryNotificationTarget, notificationDescriptors } from "./notification-wiring.js";
import { composePreviewPreflight } from "./preview-preflight.js";
import type { openPreviewStore } from "./preview-store.js";
import { PackageVersionSchema, type StartupCleanup } from "./runtime-contracts.js";
import { composeShellReads } from "./shell.js";
import { openMainThreadTimelineLog } from "./timeline-log-views.js";
import { composeRunDetailReads } from "./write-safety.js";

type PreviewStore = Extract<ReturnType<typeof openPreviewStore>, { database: unknown }>;

export function mountPreviewReads(app: DashboardApp, store: PreviewStore, cleanups: StartupCleanup[]): void {
  const { database, admission, account } = store;
  const { stateRoot, artifactRoot, profileBinding: binding } = admission;
  const { authority } = database;
  const clock = systemClock, ids = systemIdFactory;
  const appVersion = PackageVersionSchema.parse(JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8"))).version;
  const setHash = descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint));
  const descriptors = { resolve: (id: string) => SERVER_REGISTRY[id]?.descriptor };
  const { reader, projection, workerMembers, notificationReads, activity, activityPopulation } = composeDashboardReads({
    database, history: database, clock, ids, stateRoot, appVersion, descriptors, setHash, binding,
  });
  projection.rebuildFromTimeline();
  const actorLabel = () => account.name;
  const runDetail = composeRunDetailReads({ history: database, stateRoot, reader, projection, workerMembers, operatorName: () => account.timekeeper,
    timeline: openMainThreadTimelineLog(authority.timelineEvents, stateRoot, binding, close => cleanups.push(close)),
    trust: retainedPreviewTrust(authority),
  });
  const notifications = composeNotificationRoutes({ database, clock, lifecycle: reader, descriptors: notificationDescriptors,
    assertCurrent: () => admission.assertProfileRuntime(), notificationReads,
    notificationObserver: { status: () => ({ state: "stopped", pending: 0 }) },
    notificationTarget: createHistoryNotificationTarget(database, reader, notificationDescriptors),
  });
  const preflight = composePreviewPreflight({ database, clock, ids, stateRoot, artifactRoot, setHash });
  const { routes } = composeShellReads({ database, projection, clock, actorLabel, appVersion, descriptorSetHash: setHash,
    workbookCompatibility: workflows => projectWorkbookCompatibilityFromRepository(authority.workbooks, workflows),
    preflightReport: preflight.dashboard,
  });
  const hub = createDashboardStreamHub({ projection, clock, notificationList: notifications.streamList,
    runPanels: { read: (runId, signal) => readRunPanel(runDetail, runId, signal) },
    backfillGaps: { detected: async input => ({ published: false, gap: BackfillGapObservationSchema.parse(input) }) },
  });
  cleanups.push(() => hub.close());
  const identity = createSoloRequestIdentityCheckpoint({ id: "local-operator", label: actorLabel() });
  app.use("*", (c, next) => { c.set("requestActorId", identity.identify(c.req.raw)); return next(); });
  registerQueueReadRoutes(app, { queue: { day: (day, request) => projection.servedDashboardDay(day, { signal: request.signal }) } });
  registerRunDetailRoutes(app, { runDetail });
  registerNotificationRoutes(app, { notifications });
  registerShellReadRoutes(app, routes);
  registerShellEventRoute(app, { hub });
  registerPreflightReadRoutes(app, { preflight });
  registerActivityRoutes(app, { activityPopulation, activity });
}

function retainedPreviewTrust(authority: PreviewStore["database"]["authority"]) {
  const failures = createFailureResolutionQuery(authority);
  return {
    getFailure: failures.getFailure,
    failureResolution: failures,
    countFailuresByFingerprint: authority.failures.countByFingerprint,
    receiptAvailable: (id: string) => authority.evidenceReceipts.findByRun(id) !== undefined,
    ensureReceipt(id: string) {
      const receipt = authority.evidenceReceipts.findByRun(id);
      if (receipt === undefined) throw new Error("preview-run-receipt-missing");
      return receipt;
    },
  };
}
