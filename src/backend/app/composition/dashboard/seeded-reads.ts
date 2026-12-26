import { readFileSync } from "node:fs";
import { ConfigSchema } from "../../../../models/config/schema.js";
import type { ProfileAccount } from "../../../../models/profiles/public-profile.js";
import { LocalOperatorActorSchema } from "../../../../rules/identity/ids.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { cancelledAnswerAudit } from "../../../runs/commands/command-kernel.js";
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
import { registerDailyRecordsReadRoute } from "../../../transports/http/routes/daily-records-reads.js";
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
import { composeSeededPreflight } from "./seeded-preflight.js";
import { bindSeededRunRead } from "./seeded-run-read.js";
import type { SeededStore } from "./seeded-store.js";
import { createOperatorRunDetail, detailDescriptors } from "./run-detail.js";
import { PackageVersionSchema } from "./package-version.js";
import { type StartupCleanup } from "./runtime-contracts.js";
import { composeShellReads } from "./shell-reads.js";
import { mountSeededSectionReads } from "./seeded-section-reads.js";

const observerUnavailable = (): never => { throw new Error("seeded-notification-observer-unavailable"); };
const contractActorLabel = ConfigSchema.shape.actor.parse(undefined).label;

export function seededActorLabel(account: Pick<ProfileAccount, "name">): string {
  const recorded = account.name;
  return LocalOperatorActorSchema.shape.label.parse(recorded === undefined ? contractActorLabel : recorded);
}

function rebuildSeededProjection(projection: ReturnType<typeof composeDashboardReads>["projection"]): void {
  projection.rebuildFromAuthority();
  projection.rebuildFromTimeline();
  const degraded = [projection.health(), projection.logHealth()].find(health => health.state === "degraded");
  if (degraded !== undefined) throw new Error(`seeded refused to start over a degraded projection: ${degraded.lastError ?? "unknown"}`);
}

function mountSeededIdentity(app: DashboardApp, label: string): void {
  const identity = createSoloRequestIdentityCheckpoint({ id: "local-operator", label });
  app.use("*", (c, next) => {
    c.set("requestActorId", identity.identify(c.req.raw));
    return next();
  });
}

export function mountSeededReads(app: DashboardApp, store: SeededStore, cleanups: StartupCleanup[]): void {
  const { database, history, admission, account, presentationTimeline, activityTiming } = store;
  const { stateRoot, profileBinding: binding } = admission;
  const { authority } = history;
  const clock = systemClock;
  const appVersion = PackageVersionSchema.parse(JSON.parse(readFileSync(new URL("../../../../../package.json", import.meta.url), "utf8"))).version;
  const setHash = descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint));
  const descriptors = { resolve: (id: string) => SERVER_REGISTRY[id]?.descriptor };
  const reader = createRunReadLaneReader(history);
  const ledger = createTransactionHistory(authority);
  const sourceIdentity = authoritySourceDatabaseIdentity({ kind: "profile", binding });
  const activityInput = { database: history, timing: activityTiming, clock, descriptors, ledger, sourceIdentity };
  const activityPopulation = createActivityPopulationService(activityInput);
  const { reports } = activityPopulation;
  const { projection, workerMembers, notificationReads } = composeDashboardReads({ database, history, reader, ledger, reports,
    clock, stateRoot: store.lane.start.stateRoot, appVersion, setHash, binding, timeline: presentationTimeline });
  rebuildSeededProjection(projection);
  const actorLabel = () => seededActorLabel(account);
  const runDetail = createOperatorRunDetail({ stateRoot, projection, database: history, workerMembers, operatorName: () => account.timekeeper,
    timeline: presentationTimeline, runReader: reader, canonical: { reader, database: history, descriptors: detailDescriptors }, trust: retainedSeededTrust(authority), cancelledAnswerAudit });
  bindSeededRunRead(runDetail, store);
  const notifications = composeNotificationRoutes({ database: history, clock, lifecycle: reader, descriptors: notificationDescriptors,
    assertCurrent: () => admission.assertProfileRuntime(), notificationReads,
    notificationObserver: { status: () => ({ state: "stopped", pending: 0 }), healthDueAt: observerUnavailable, observe: observerUnavailable,
      observeSources: observerUnavailable, onStatusChange: observerUnavailable, stop: observerUnavailable },
    notificationTarget: createHistoryNotificationTarget(history, reader, notificationDescriptors),
  });
  const preflight = composeSeededPreflight();
  const { routes } = composeShellReads({ database: history, sourceIdentity, projection, clock, actorLabel, appVersion, descriptorSetHash: setHash,
    workbookCompatibility: workflows => projectWorkbookCompatibilityFromRepository(database.authority.workbooks, workflows),
    preflightReport: undefined,
  });
  const hub = createDashboardStreamHub({ projection, clock, notificationList: notifications.streamList,
    notificationStatus: { read: () => ({ state: "ready", pending: 0 }), onChange: () => () => undefined },
    runPanels: { read: (runId, signal) => readRunPanel(runDetail, runId, signal), describeRefusal: () => { throw new Error("seeded-run-panel-refusal-undescribed"); } },
    backfillGaps: { detected: async input => ({ published: false, gap: BackfillGapObservationSchema.parse(input) }) },
  });
  cleanups.push(() => hub.close());
  mountSeededIdentity(app, actorLabel());
  registerQueueReadRoutes(app, { queue: { day: (day, request) => projection.servedDashboardDay(day, { signal: request.signal }) } });
  registerRunDetailRoutes(app, { runDetail });
  mountSeededSectionReads(app, store, { clock, setHash, runDetail });
  registerTrustRoutes(app, { runDetail });
  registerNotificationRoutes(app, { notifications });
  registerShellReadRoutes(app, routes);
  registerDailyRecordsReadRoute(app, routes.dailyRecords);
  registerShellEventRoute(app, { hub });
  registerPreflightReadRoutes(app, { preflight });
  registerActivityRoutes(app, { activityPopulation, activity: reports });
}

function retainedSeededTrust(authority: SeededStore["database"]["authority"]) {
  const failures = createFailureResolutionQuery(authority);
  return {
    getFailure: failures.getFailure,
    failureResolution: failures,
    countFailuresByFingerprint: authority.failures.countByFingerprint,
    receiptAvailable: (id: string) => authority.evidenceReceipts.findByRun(id) !== undefined,
    ensureReceipt: (id: string) => {
      const receipt = authority.evidenceReceipts.findByRun(id);
      if (receipt === undefined) throw new Error("seeded-run-receipt-missing");
      return receipt;
    },
  };
}
