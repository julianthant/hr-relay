import { type ApplicationUpdateHost } from "../../../runs/lifecycle/application-lifecycle.js";
import type { ProfileOnboardingDuoProvider } from "../../../profiles/onboarding-duo.js";
import type { OnboardingDuoProviderOptions } from "../../../runtime/browser/onboarding-duo-provider.js";
import { RuntimeAdmission } from "../../../storage/admission/admission.js";
import type { RuntimePreflightRunnerFactory } from "../../preflight/runtime-runners.js";
import type { probeOwnedViteServer } from "../../host/local-vite-probe.js";
import { createTrustNotifications } from "./notifications.js";
import type { createProfileSettingsProcesses } from "./profile-settings-processes.js";
import type { z } from "zod";
import type { SeedScenario } from "../../../../models/dashboard/environment.js";
import type { PreflightReportWireSchema } from "../../../../models/preflight/preflight-contract.js";
import type { RuntimeIsolation } from "../../../../models/config/define-runtime-isolation.js";
import { type IdFactory } from "../../../../rules/identity/identifiers.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { MonotonicDeadlineScheduler } from "../../../runtime/scheduling/deadline-scheduler.js";
import type { WorkerCliLaunchSpec, WorkerProcessSpawner, WorkerSpawnRequest } from "./worker-process.js";
import { RuntimeLifetimeLock } from "../../../storage/admission/lifetime-lock.js";
import { type NoteTimelineWriter } from "../../../storage/events/note-timeline-writer.js";
import type { ShutdownBackup } from "../../../storage/maintenance/shutdown-backup-launch.js";
import type { AccountDeletionCommit, ProfileRuntimeActivity, ProfileRuntimeLogout, ProfileRuntimeStorage } from "../../../profiles/profile-runtime.js";
import { startDashboardHttpServer,type DashboardHttpListener,type DashboardHttpServer } from "../../../transports/http/http-server.js";
import { copySigninFixtureWorkspace, runtimeProfile } from "../../config/runtime-isolation.js";
import { docsDemo, hasDocsDemoMarker } from "../../config/demo-profile.js";
import { DashboardFrontendModeSchema } from "../../../../models/config/define-runtime-isolation.js";

export function docsDemoRegistryBinding(machine: RuntimeAdmission) {
  const workspace = machine.readInstallationContext()?.workspace;
  if (workspace === undefined || runtimeProfile !== "development" || copySigninFixtureWorkspace() !== workspace
    || !hasDocsDemoMarker(workspace)) return undefined;
  const registry = machine.readProfileRegistry();
  const [person] = registry.profiles;
  if (registry.profiles.length !== 1 || person === undefined || person.profileId !== registry.activeProfileId || person.firstName !== docsDemo.firstName
    || person.lastName !== docsDemo.lastName) throw new Error("docs-demo-profile-invalid");
  return { installationId: registry.installationId, profileId: person.profileId, epoch: registry.sessionGeneration };
}

export function docsDemoRefuses(request: Request): boolean {
  return request.method !== "GET" && request.method !== "HEAD";
}

export type DashboardStopFailure = Readonly<{ step: "backup-note" | "transport-close" | "stream-close" | "loop-monitor-stop" | "worker-stop" | "read-lane-force-terminated"; cause: unknown }>;

export interface DashboardRuntime {
  readonly shutdownRequested?: Promise<void>;
  readonly port: number;
  readonly noteWriter: NoteTimelineWriter;
  readonly notificationStatus: ReturnType<typeof createTrustNotifications>["observer"]["status"];
  drainForLogout(commit?: AccountDeletionCommit): Promise<void>;
  detach(onStopFailure?: (failure: DashboardStopFailure) => void): Promise<void>;
  stop(): Promise<void>;
}

export type DashboardFrontendMode = z.infer<typeof DashboardFrontendModeSchema>;

export interface DashboardComposeInput {
  readonly onInitialPreflight?: (report: z.infer<typeof PreflightReportWireSchema>) => void;
  readonly requestApplicationQuit?: () => void;
  readonly updateHost?: ApplicationUpdateHost;
  readonly lifetimeLock: RuntimeLifetimeLock;
  readonly shutdownBackup?: ShutdownBackup;
  readonly onboardingDuo?: ProfileOnboardingDuoProvider;
  readonly copySignin?: NonNullable<OnboardingDuoProviderOptions["copySignin"]> & { readonly skipQueuedRestore?: true };
  readonly profileSettingsProcesses?: typeof createProfileSettingsProcesses;
  readonly admission?: RuntimeAdmission;
  readonly profile?: Readonly<{ token: string; runtime: Readonly<{
    storage: Pick<ProfileRuntimeStorage, "assertMachineOwner" | "assertCurrent" | "selectedContext" | "prepareSelectedContext">;
    activity: ProfileRuntimeActivity;
    logout: Pick<ProfileRuntimeLogout, "beginClose" | "drainForLogout" | "awaitClosurePreparation" | "close">;
  }> }>;
  readonly isolation: RuntimeIsolation;
  readonly env?: NodeJS.ProcessEnv;
  readonly interactive?: Readonly<{ scenario: SeedScenario; workflowId: string; refuse: (request: Request) => Promise<Response | undefined> }>;
  readonly clock?: Clock;
  readonly loopDelay?: false | Readonly<{ stop(): void }>;
  readonly ids?: IdFactory;
  readonly repoRoot?: string;
  readonly frontend?: DashboardFrontendMode;
  readonly startPlanTtlMs?: number;
  readonly backendPortOverride?: number;
  readonly preflightRunnerFactory?: RuntimePreflightRunnerFactory;
  readonly httpServerStarter?: (input: Parameters<typeof startDashboardHttpServer>[0]) => Promise<DashboardHttpServer>;
  readonly applicationTransport?: Readonly<{
    listener: DashboardHttpListener;
    accepts: (request: Request) => boolean;
    consumeAdmission(request: Request): void;
  }>;
  readonly frontendPortOverride?: number;
  readonly frontendProbe?: typeof probeOwnedViteServer;

  readonly workerProcess?: Readonly<{
    spawn?(request: WorkerSpawnRequest, productionSpawn: WorkerProcessSpawner): ReturnType<WorkerProcessSpawner>;
    launch?: WorkerCliLaunchSpec;
    scheduler?: MonotonicDeadlineScheduler;
    faultSink?: (line: string) => void;
  }>;
}

export type StartupCleanup = () => void | Promise<void>;
export interface StartupCustody { revoke?: () => void; readonly failedClosures: unknown[]; transportClosed: boolean; closeWorkerControl?: StartupCleanup }
