import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import type { SettingsFileRecord } from "../../../models/config/settings.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import { causeChainToken, serializeErrorCauses, type ErrorCause } from "../../../models/failures/error-origins.js";
import { personStartupTransition, PersonStartupStandingRefusedError, UNCHECKED_STARTUP_STANDING, type HeldStartupStanding, type PersonStartupEvent, type PersonStartupStanding } from "../../../rules/storage/person-startup-standing.js";
import type { Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission, StartupPredecessorRepair, StartupRegistrationProof } from "../admission/admission.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import type { AuthorityRepositories } from "../sqlite/authority-repositories.js";
import { StorageMaintenanceCustodyUnavailableError } from "./custody-availability.js";
import { ProfileRestoreBrowserCustodyUnprovedError, type ProfileBrowserClosure } from "./profile-inventory.js";
import type { upgradeProtectedSettings } from "./protected-settings-upgrade.js";

export class RegisteredPersonUpgradeRefusedError extends Error {
  readonly code: "STORAGE_PROFILE_UPGRADE_REFUSED" | "STORAGE_PROFILE_UPGRADE_UNRESOLVED_WRITES";
  constructor(cause: unknown) {
    const code = causedByUnresolvedWrites(cause) ? "STORAGE_PROFILE_UPGRADE_UNRESOLVED_WRITES" : "STORAGE_PROFILE_UPGRADE_REFUSED";
    super(ERROR_CATALOG[code].text, { cause });
    this.code = code;
    this.name = "RegisteredPersonUpgradeRefusedError";
  }
}

function causedByUnresolvedWrites(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause.message === "authority-upgrade-unresolved-writes") return true;
  }
  return false;
}

export const buildVersion = () => z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL("../../../../package.json", import.meta.url), "utf8"))).version;
export function machineWideStartupFailure(error: unknown, seen = new Set<unknown>()): boolean {
  if (seen.has(error)) return false;
  seen.add(error);
  if (hasUnprovedSourceClosure(error) || error instanceof StorageMaintenanceCustodyUnavailableError || error instanceof ProfileRestoreBrowserCustodyUnprovedError) return true;
  if (!(error instanceof Error)) return false;
  return machineWideStartupFailure(error.cause, seen) || error instanceof AggregateError && (error.errors as readonly unknown[]).some(nested => machineWideStartupFailure(nested, seen));
}

export function heldStepCode(error: unknown): ErrorCatalogCode {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const parsed = ErrorCatalogCodeSchema.safeParse(code);
  return parsed.success ? parsed.data : "PROFILE_STARTUP_CONVERSION_REFUSED";
}

const startupStandings = new WeakMap<object, Map<string, PersonStartupStanding>>();
export function startupStandingsFor(lifetime: object): Map<string, PersonStartupStanding> {
  const standings = startupStandings.get(lifetime) ?? new Map<string, PersonStartupStanding>();
  startupStandings.set(lifetime, standings);
  return standings;
}

export function advanceStartupStanding(standings: Map<string, PersonStartupStanding>, profileId: string, event: PersonStartupEvent): boolean {
  const before = standings.get(profileId) ?? UNCHECKED_STARTUP_STANDING;
  const next = personStartupTransition(before, event);
  if ("refused" in next) throw new PersonStartupStandingRefusedError(next.refused, before.standing, event.type);
  if (next.state === before) return false;
  if (next.state.standing === "held" && before.standing !== "held") standings.delete(profileId);
  standings.set(profileId, next.state);
  return next.state.standing === "held";
}

export function isStartupHeld(standings: ReadonlyMap<string, PersonStartupStanding> | undefined, profileId: string): boolean {
  return standings?.get(profileId)?.standing === "held";
}

export function isStartupProfileHeld(lifetime: RuntimeLifetimeLock, profileId: string): boolean {
  return startupStandingForProfile(lifetime, profileId)?.standing === "held";
}

export function startupHolds(standings: ReadonlyMap<string, PersonStartupStanding>): HeldStartupStanding[] {
  return [...standings.values()].filter((standing): standing is HeldStartupStanding => standing.standing === "held");
}

export function startupStandingForProfile(lifetime: object, profileId: string): PersonStartupStanding | undefined {
  return startupStandings.get(lifetime)?.get(profileId);
}

export class AutomaticPersonRepairRefusedError extends Error {
  readonly code = "STORAGE_AUTOMATIC_REPAIR_REFUSED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_AUTOMATIC_REPAIR_REFUSED.text, { cause }); this.name = "AutomaticPersonRepairRefusedError"; }
}

export interface StartupPersonStoreDependencies {
  readonly startupBuild: () => string;
  readonly withStoppedMachineStorage: <Result>(workspace: string, lifetime: RuntimeLifetimeLock,
    work: (machine: RuntimeAdmission, owned: RuntimeAdmission[]) => Promise<Result>,
    repairAtStartup?: StartupPredecessorRepair) => Promise<Result>;
  readonly profileBrowserClosure: ProfileBrowserClosure;
  readonly appendEmergencyFault: (input: { stateRoot: string; build: string; code: string; now: Date; area: string; reason: string;
    cause?: Pick<ErrorCause, "name" | "stack"> }) => unknown;
  readonly rebuildStagedProjections: (stateRoot: string, appVersion: string, clock: Clock, admission: RuntimeAdmission) =>
    (stagedPath: string, restoreAdmission: OfflineMaintenanceOperation) => Promise<void>;
  readonly openStoppedStartupRecovery: (machine: RuntimeAdmission, admission: RuntimeAdmission, clock: Clock) => AuthorityDatabase;
  readonly reconcileStoppedStartupCrash: (input: { machine: RuntimeAdmission; admission: RuntimeAdmission; database: AuthorityDatabase;
    clock: Clock; lock: RuntimeLifetimeLock }) => void;
  readonly StartupCrashRecoveryRefusedError: new (cause: unknown) => Error;
  readonly composeProfileRuntime: (input: { admission: RuntimeAdmission; hostFacts: HostConfigFacts; clock: Clock }) => {
    readonly storage: {
      readonly settlement: {
        logoutOperations(): readonly { readonly operationId: string; readonly profileId: string; readonly phase: string }[];
        resumeLogout(operationId: string): unknown;
      };
    };
    readonly logout: {
      awaitClosurePreparation(profileId: string): Promise<void>;
      close(): Promise<void>;
    };
  };
  readonly createProfileSession: (input: { machineRoot: string; admission: RuntimeAdmission; clock: Clock }) => {
    recoverOnboarding(options: { deferActivation: boolean; finishOnly: boolean; registrationProofs: readonly StartupRegistrationProof[] }): Promise<void>;
    closeOnboarding(): Promise<void>;
    close(): void;
    reconcileDuoReenrolCommits(): readonly { readonly profileId: string; readonly error: Error & { readonly code: ErrorCatalogCode } }[];
  };
  readonly createProfileRegistry: (admission: RuntimeAdmission) => {
    read(): { readonly activeProfileId: string | null };
    advanceSession(profileId: null, reason: "profile-startup-held"): unknown;
  };
  readonly readableWorkflowDescriptors: () => NonNullable<Parameters<typeof upgradeProtectedSettings>[3]["descriptors"]>;
  readonly upgradeStoppedControl: (control: RuntimeAdmission, hostFacts: HostConfigFacts, clock: Clock) => Promise<void>;
  readonly openFixedLayoutSource: (machine: RuntimeAdmission, admission: RuntimeAdmission, clock: Clock) => AuthorityDatabase;
  readonly readBootSettings: (repositories: AuthorityRepositories) => SettingsFileRecord;
}

export interface StartupContext {
  dependencies: StartupPersonStoreDependencies;
  workspace: string;
  lifetime: RuntimeLifetimeLock;
  hostFacts: HostConfigFacts;
  clock: Clock;
}

export type StartupRun = StartupContext & { standings: Map<string, PersonStartupStanding> };

export function logRefusalReason({ dependencies, workspace, clock }: StartupContext, refusal: Error & { code: string }, area: string): void {
  const stateRoot = join(workspace, rebuildRuntimeIsolation.stateRoot);
  const { appendEmergencyFault } = dependencies;
  const reason = causeChainToken(refusal.cause) ?? "unnamed-cause";
  try {
    const build = buildVersion(), now = clock.now();
    appendEmergencyFault({ stateRoot, build, code: refusal.code, now, area, reason });
    for (const cause of serializeErrorCauses(refusal.cause)) {
      appendEmergencyFault({ stateRoot, build, code: cause.code, cause, now, area, reason: cause.reason });
    }
  } catch { return; }
}

function hasStringCode(refusal: Error): refusal is Error & { code: string } {
  return "code" in refusal && typeof refusal.code === "string";
}

function codedHeldRefusal(refusal: unknown): (Error & { code: string }) | undefined {
  if (!(refusal instanceof Error)) return undefined;
  return hasStringCode(refusal) ? refusal : new RegisteredPersonUpgradeRefusedError(refusal);
}

export function logHeldPerson(context: StartupContext, refusal: unknown, area: string): void {
  const coded = codedHeldRefusal(refusal);
  if (coded === undefined) return;
  logRefusalReason(context, coded, area);
}
