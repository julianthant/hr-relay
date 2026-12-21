import { registerAssistantRoutes } from "./assistant.js";
import { registerChatGptAccountRoutes } from "./chatgpt-account.js";
import { registerWorkbookRoutes } from "./workbooks.js";
import { registerNotificationRoutes } from "./notifications.js";
import { registerShellRoutes } from "./shell.js";
import { registerSettingsPreflightRoutes } from "./settings-preflight.js";
import { registerSettingsRoutes } from "./settings.js";
import { registerStorageRoutes } from "./storage.js";
import { registerExplorerRoutes } from "./explorer.js";
import { registerActivityRoutes } from "./activity.js";
import { registerQueueRoutes } from "./queue.js";
import { registerIntakeRoutes } from "./intake.js";
import { registerOcrRoutes } from "./ocr.js";
import { registerCommandsRoutes } from "./commands.js";
import { resolveGateArmAnswer, resolveIdentityGateAnswer } from "../../../runs/queries/run-detail.js";
import { registerRunDetailRoutes } from "./run-detail.js";
import type { DashboardApp, DashboardAppDeps } from "./api-types.js";
import { registerDataRoutes } from "./data.js";
import { registerTrustRoutes } from "./trust.js";
import { composeDataQueries } from "../../../app/composition/dashboard/data.js";
import { composeRerunValuesQuery } from "../../../app/composition/dashboard/rerun-values-query.js";
import type { DebugEventEmitter } from "../../../logs/debug-events.js";

export function registerDashboardFeatures(app: DashboardApp, deps: DashboardAppDeps, debugEvents: DebugEventEmitter): void {
  registerDataRoutes(app, () => deps.data ?? composeDataQueries(deps.runDetail, composeRerunValuesQuery(deps.runDetail)));
  registerRunDetailRoutes(app, deps);
  registerTrustRoutes(app, deps);
  registerShellRoutes(app, { ...deps, debugEvents });
  registerNotificationRoutes(app, deps);
  registerSettingsPreflightRoutes(app, { preflight: deps.preflight });
  registerSettingsRoutes(app, deps);
  registerChatGptAccountRoutes(app, { ...deps, debugEvents, clock: deps.bootstrap.clock });
  registerAssistantRoutes(app, deps.assistant);
  registerStorageRoutes(app, deps);
  registerExplorerRoutes(app, deps);
  registerActivityRoutes(app, { activityPopulation: deps.activityPopulation, activity: deps.activity ?? { read: () => { throw new Error("activity-service-not-configured"); } } });
  registerQueueRoutes(app, { startPlans: deps.startPlans, queue: { day: (day, request) => deps.projection.servedDashboardDay(day, {
    signal: request.signal, ...(request.tab === undefined ? {} : { slot: { subscriberId: request.tab, slot: "queue-day" } }) }) } });
  registerIntakeRoutes(app, deps);
  registerOcrRoutes(app, deps);
  registerWorkbookRoutes(app, deps);
  registerCommandsRoutes(app, { clock: deps.bootstrap.clock, commands: deps.commands, resolveWriteCommand: deps.resolveWriteCommand, commandJournal: deps.commandJournal,
    bulkCommandAcceptances: deps.bulkCommandAcceptances, protectedCommandAcceptedAt: deps.protectedCommandAcceptedAt,
    intake: deps.intake, resolveIdentityGateAnswer: (answer, journaled) => resolveIdentityGateAnswer(deps.runDetail, answer, journaled),
    resolveGateArmAnswer: (answer, journaled) => resolveGateArmAnswer(deps.runDetail, answer, journaled),
    ...(deps.workerCommandResult === undefined ? {} : { workerCommandResult: deps.workerCommandResult }),
    ...(deps.resumeCommandResult === undefined ? {} : { resumeCommandResult: deps.resumeCommandResult }),
    ...(deps.retryCommandResult === undefined ? {} : { retryCommandResult: deps.retryCommandResult }),
    ...(deps.refuseSampleCommand === undefined ? {} : { refuseSampleCommand: deps.refuseSampleCommand }) });
}
