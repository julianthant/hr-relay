import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { LogoutOperationSchema, type LogoutOperation } from "../../models/profiles/profile.js";
import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";
import type { Clock } from "../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { appendEmergencyFault } from "../logs/emergency-faults.js";
import { reconcileStoppedLogout } from "../runs/lifecycle/startup-crash-recovery.js";
import { profileBrowserClosure } from "../runtime/browser/profile-browser-closure.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../storage/admission/lifetime-lock.js";
import { readPrivateFile } from "../storage/configuration/credential-safe-file.js";
import { appendLocalDebug } from "../storage/events/local-debug-log.js";
import { buildVersion, RuntimeCustodyUncertainError } from "../storage/maintenance/startup-person-stores.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { AuthorityWriterBusyError } from "../storage/sqlite/authority-errors.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import type { captureSelectedProfileStorage, Owned } from "./profile-runtime.js";
import type { createProfileSession } from "./profile-session.js";

type ProfileRuntimeLogoutDependencies = Readonly<{
  machine: RuntimeAdmission;
  resources: ReadonlyMap<string, { ordinary?: Owned; settlement?: Pick<Owned, "admission" | "credentials"> }>;
  clock: Clock;
  initializeOwners: (profileId: string, expected: RuntimeAdmission) => Owned;
  createActivity: (entry: Owned, context: NonNullable<Owned["context"]>) => NonNullable<Owned["activity"]>;
  captureSelectedProfileStorage: typeof captureSelectedProfileStorage;
  getSession: () => Pick<ReturnType<typeof createProfileSession>, "prepareCurrentStorage" | "closeOnboarding" | "close">;
  assertCurrent: (token: string) => void;
}>;

function logDrainRefusal(stateRoot: string, reason: () => string, clock: Clock): void {
  try {
    const token = reason();
    appendEmergencyFault({ stateRoot, build: buildVersion(), code: "RUNTIME_CUSTODY_UNCERTAIN", now: clock.now(), area: "profile-work-drain", reason: token });
  } catch { /* the drain refusal still reaches the caller */ }
}

/** Counts, never values, of each custody kind that holds a person's closure open; any count above zero is busy. */
export function profileResourceCustodyHolds(before: ReturnType<AuthorityDatabase["readProfileResourceCustody"]>): ProfileBusyCounts {
  return { runs: before.runs.filter(run => run.lifecycle.state !== "terminal" && run.pause?.state !== "paused").length,
    writes: before.writeIntents.filter(intent => intent.status !== "committed" && intent.status !== "observed-present").length,
    duo: before.duoLeases.filter(lease => lease.state === "held").length, artifacts: before.pendingArtifacts.length, children: 0, commands: 0 };
}

export function activeCustodyCounts(holds: ProfileBusyCounts): ProfileBusyCounts | undefined {
  return Object.values(holds).some(count => count > 0) ? holds : undefined;
}

/** A boot-log reason token naming only the kinds that hold the closure open, e.g. busy-runs-1-artifacts-2. */
export function custodyHoldsReason(holds: ProfileBusyCounts): string {
  const named = Object.entries(holds).filter(([, count]) => count > 0).map(([kind, count]) => `${kind}-${String(count)}`);
  return (named.length === 0 ? "busy-none" : `busy-${named.join("-")}`).slice(0, 128).replace(/-+$/u, "");
}

const pendingLogoutServices = Object.freeze({ browserClosure: profileBrowserClosure, recover: reconcileStoppedLogout });

function createClosurePreparation({ machine, resources, clock, initializeOwners, getSession }: Pick<ProfileRuntimeLogoutDependencies,
  "machine" | "resources" | "clock" | "initializeOwners" | "getSession">) {
  const completedLogouts = new Map<string, Readonly<{ profileId: string; epoch: number }>>();
  type ColdLogout = { operationId: string; completion: Promise<void>; state: "pending" | "ready" | "failed"; busy?: ProfileBusyCounts | false; error?: unknown };
  const coldLogouts = new Map<string, ColdLogout>();
  const pendingLogout = (profileId: string, entry: Owned): LogoutOperation => {
    try {
    if (entry.logout === undefined) throw new Error("profile-logout-source-unprepared");
    const directory = join(machine.stateRoot, "machine", "operations");
    const operations = readdirSync(directory).filter(name => name.endsWith(".json")).flatMap(name => {
      const file = readPrivateFile(join(directory, name), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-logout-operation-missing");
      const parsed = LogoutOperationSchema.safeParse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      return parsed.success && parsed.data.profileId === profileId && parsed.data.phase !== "complete" ? [parsed.data] : [];
    });
    const operation = operations[0];
    if (operations.length !== 1 || operation === undefined || operation.sessionGeneration !== entry.logout.epoch
      || canonicalJsonStringify(operation.source) !== canonicalJsonStringify(entry.logout.source)
      || entry.logout.operationId !== undefined && entry.logout.operationId !== operation.operationId) throw new Error("profile-logout-operation-source-changed");
    entry.logout.operationId = operation.operationId;
    return operation;
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
      throw error;
    }
  };
  let closePurpose: "logout" | "shutdown" = "logout";
  const prepareClosure = (profileId: string): void => {
    const entry = resources.get(profileId)?.ordinary;
    if (entry?.activity === undefined || entry.context === undefined || entry.inventory === undefined) throw new Error("profile-resource-custody-unavailable");
    if (entry.preparation !== undefined) return;
    if (entry.logout === undefined) {
      if (closePurpose === "shutdown") entry.activity.requestShutdown(profileId);
      else entry.activity.requestCancellation(profileId);
    }
    const completion = (async () => {
      await entry.activity!.awaitCancellation();
      if (entry.logout !== undefined) {
        const lifetime = machine.lifetime;
        if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-controller-required");
        await lifetime.awaitOwnedChildrenClosed();
        if (entry.logoutDrain?.state !== "ready") throw new Error("profile-logout-drain-unproved");
        const operation = pendingLogout(profileId, entry);
        const stopped = await entry.context!.database.settlePendingLogout(machine, operation, pendingLogoutServices);
        entry.logout.stopped = stopped;
        entry.logout.busy = activeCustodyCounts(profileResourceCustodyHolds(stopped.facts)) ?? false;
        if (!entry.logout.busy) {
          await stopped.complete();
          completedLogouts.set(operation.operationId, { profileId, epoch: operation.sessionGeneration + 1 });
        }
        stopped.dispose(); delete entry.logout.stopped;
        entry.state = "closed";
      } else {
        if (entry.activity!.hasUnquiescedWork(profileId)) { delete entry.preparation; return; }
        await entry.context!.account.close();
        if (closePurpose === "shutdown") await entry.inventory!.prepareShutdown();
        else await entry.inventory!.prepare();
      }
      entry.preparation = { state: "ready" };
    })();
    entry.preparation = { state: "pending", completion };
    void completion.catch(error => {
      if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
      entry.preparation = { state: "failed", error };
    });
  };
  const prepareColdLogout = (inputOperation: LogoutOperation): void => {
    if (resources.get(inputOperation.profileId)?.ordinary?.logout !== undefined) return;
    if (resources.has(inputOperation.profileId)) throw new Error("profile-logout-cold-owner-already-constructed");
    const existing = coldLogouts.get(inputOperation.profileId);
    if (existing !== undefined) {
      if (existing.operationId !== inputOperation.operationId) throw new Error("profile-logout-cold-operation-changed");
      if (existing.state === "failed") {
        if (!hasUnprovedSourceClosure(existing.error)) coldLogouts.delete(inputOperation.profileId);
        throw existing.error;
      }
      return;
    }
    machine.machine.assertColdPendingLogout(inputOperation);
    const job: ColdLogout = {
      operationId: inputOperation.operationId, state: "pending", completion: Promise.resolve(),
    };
    coldLogouts.set(inputOperation.profileId, job);
    job.completion = (async () => {
      await Promise.resolve();
      const file = readPrivateFile(join(machine.stateRoot, "machine", "operations", `${inputOperation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("profile-logout-cold-operation-missing");
      const operation = LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      machine.machine.assertColdPendingLogout(operation);
      const stopped = await AuthorityDatabase.resumePendingLogout(machine, operation, pendingLogoutServices, clock);
      job.busy = activeCustodyCounts(profileResourceCustodyHolds(stopped.facts)) ?? false;
      if (!job.busy) {
        await stopped.complete();
      }
      stopped.dispose();
      if (!job.busy) completedLogouts.set(operation.operationId, { profileId: operation.profileId, epoch: operation.sessionGeneration + 1 });
      job.state = "ready";
    })();
    void job.completion.catch(error => {
      if (hasUnprovedSourceClosure(error)) machine.retainSourceClosure(error);
      job.state = "failed"; job.error = error;
    });
  };
  const beginClose = (purpose: "logout" | "shutdown" = "logout"): void => {
    closePurpose = purpose;
    let initializationFailure: { error: unknown } | undefined;
    for (const [profileId, entry] of resources) {
      const ordinary = entry.ordinary;
      if (ordinary?.context === undefined || ordinary.state !== "open") continue;
      try { if (ordinary.activity === undefined || ordinary.inventory === undefined) initializeOwners(profileId, ordinary.admission); }
      catch (error) { initializationFailure = { error }; break; }
    }
    for (const { ordinary } of resources.values()) {
      if (ordinary === undefined || ordinary.state === "closed") continue;
      ordinary.state = "closing";
      // A slow custody read must not advance the generation it just observed.
      if (purpose === "shutdown") ordinary.context?.attachSlowOperations({ emit: event => appendLocalDebug({
        stateRoot: ordinary.admission.stateRoot, build: buildVersion(), now: clock.now(), event: { ...event, category: "boot", pinned: false },
      }) });
    }
    if (initializationFailure !== undefined) throw new RuntimeCustodyUncertainError([initializationFailure.error]);
    try {
      for (const [profileId, entry] of resources) {
        const ordinary = entry.ordinary;
        if (ordinary?.context === undefined || ordinary.state === "closed") continue;
        if (ordinary.activity === undefined) throw new Error("profile-resource-custody-unavailable");
        if (purpose === "shutdown" && ordinary.logout === undefined) ordinary.activity.requestShutdown(profileId);
        else ordinary.activity.requestCancellation(profileId);
      }
    } catch (error) { throw new RuntimeCustodyUncertainError([error]); }
  };
  return { pendingLogout, prepareColdLogout, coldLogouts, beginClose,
    completedLogout: (operationId: string) => completedLogouts.get(operationId),
    awaitClosurePreparation: async (profileId: string): Promise<void> => {
      const cold = coldLogouts.get(profileId);
      if (cold !== undefined) {
        await cold.completion;
        if (cold.state !== "ready") {
          if (cold.error instanceof Error) throw cold.error;
          throw new Error("profile-logout-cold-closure-unproved", { cause: cold.error });
        }
        return;
      }
      const resource = resources.get(profileId), entry = resource?.ordinary;
      if (entry?.context !== undefined && entry.state !== "closed") prepareClosure(profileId);
      if (entry?.preparation?.state === "pending") await entry.preparation.completion;
      if (entry?.preparation?.state === "failed") throw entry.preparation.error;
      if (entry?.preparation?.state !== "ready") {
        const activity = entry?.activity;
        if (activity !== undefined) logDrainRefusal(machine.stateRoot, () => activity.busyReason(profileId), clock);
        throw new Error("profile-work-drain-unproved");
      }
    },
    close: async (purpose: "logout" | "shutdown" = closePurpose): Promise<void> => {
      beginClose(purpose);
      for (const cold of coldLogouts.values()) {
        try { await cold.completion; }
        catch (error) { if (hasUnprovedSourceClosure(error)) throw error; }
      }
      try { await getSession().closeOnboarding(); }
      catch (error) { throw new RuntimeCustodyUncertainError([error]); }
      for (const [profileId, entry] of resources) {
        const ordinary = entry.ordinary;
        if (ordinary?.context === undefined || ordinary.state === "closed") continue;
        prepareClosure(profileId);
        if (ordinary.preparation?.state === "pending") {
          try { await ordinary.preparation.completion; }
          catch (error) { throw new RuntimeCustodyUncertainError([error]); }
        }
        if (ordinary.preparation?.state === "failed") throw new RuntimeCustodyUncertainError([ordinary.preparation.error]);
        if (ordinary.preparation?.state !== "ready") throw new RuntimeCustodyUncertainError([new Error("profile-resource-closure-unproved")]);
        try { ordinary.context.database.close(); ordinary.state = "closed"; }
        catch (error) { throw new RuntimeCustodyUncertainError([error]); }
      }
      try {
        getSession().close();
      } catch (error) { throw new RuntimeCustodyUncertainError([error]); }
    },
  };
}

export function createProfileRuntimeLogout(dependencies: ProfileRuntimeLogoutDependencies) {
  const { machine, resources, initializeOwners, createActivity, captureSelectedProfileStorage, getSession, assertCurrent } = dependencies;
  const { pendingLogout, prepareColdLogout, coldLogouts, completedLogout, beginClose, awaitClosurePreparation, close } = createClosurePreparation(dependencies);
  const busyCounts = (profileId: string): ProfileBusyCounts | undefined => {
    const entry = resources.get(profileId)?.ordinary;
    if (entry?.logout !== undefined) return entry.logout.busy || undefined;
    const cold = coldLogouts.get(profileId);
    if (cold !== undefined) return cold.busy || undefined;
    if (entry?.context !== undefined && entry.state !== "closed" && entry.supervision.state !== "constructing") {
      return (entry.activity ?? createActivity(entry, entry.context)).busyCounts(profileId);
    }
    return undefined;
  };
  /** Proves the held drain idle, or records it busy with its admission hold kept and refuses with its counts. */
  const settleLogoutDrain = (entry: Owned, profileId: string, epoch: number, commandId: string): void => {
    entry.admission.assertProfileRuntime();
    const current = machine.readProfileRegistry();
    if (current.sessionGeneration !== epoch || current.activeProfileId !== profileId) throw new Error("profile-logout-drain-owner-changed");
    const heldAdmission = entry.context!.database.authority.runs.admission();
    if (heldAdmission.state !== "draining" || heldAdmission.commandId !== commandId) throw new Error("profile-logout-admission-changed");
    const counts = entry.activity!.busyCounts(profileId);
    if (counts !== undefined) {
      // The session stays usable while its admission hold keeps new work out; the next log out proves idle again.
      entry.logoutDrain = { state: "busy", epoch, commandId }; entry.state = "open";
      throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: counts });
    }
    entry.logoutDrain = { state: "ready", epoch, commandId, custody: entry.context!.database.readProfileResourceCustody() }; entry.state = "closing";
  };
  return { pendingLogout, prepareColdLogout, completedLogout,
    beginClose, awaitClosurePreparation, close, busyCounts,
    /** A log out whose drain found counted work: its admission hold is kept and the session is not revoked. */
    logoutHeld: (profileId: string): boolean => resources.get(profileId)?.ordinary?.logoutDrain?.state === "busy",
    drainForLogout: async (token: string): Promise<void> => {
      const available = getSession().prepareCurrentStorage(token);
      if (available.state !== "available") throw new ProfileSessionRefusedError(available.code);
      const selected = captureSelectedProfileStorage(machine);
      const profileId = selected.profileId, held = resources.get(profileId)?.ordinary;
      if (held === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
      if (held.logoutDrain !== undefined) {
        if (held.logoutDrain.epoch !== selected.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
        if (held.logoutDrain.state === "failed") throw held.logoutDrain.error;
        if (held.logoutDrain.state === "pending") await held.logoutDrain.completion;
        // A busy drain keeps its admission hold; only the idle proof runs again.
        if (held.logoutDrain.state === "busy") settleLogoutDrain(initializeOwners(profileId, held.admission), profileId, selected.epoch, held.logoutDrain.commandId);
        return;
      }
      assertCurrent(token);
      const entry = initializeOwners(profileId, held.admission), epoch = selected.epoch;
      entry.state = "closing";
      let admissionHeld = false;
      const completion = (async () => {
        const commandId = randomUUID();
        entry.context!.database.withAuthorityTransaction(repositories => {
          const runtime = repositories.runtimeConfig.get();
          if (runtime === undefined) throw new Error("application-runtime-unavailable");
          repositories.runs.holdAdmission({ commandId, runtimeGeneration: runtime.generation, reason: "logout" });
        });
        admissionHeld = true;
        entry.activity!.requestCancellation(profileId);
        await entry.activity!.awaitCancellation();
        const lifetime = machine.lifetime;
        if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-controller-required");
        await lifetime.awaitOwnedChildrenClosed();
        await entry.context!.account.signOut();
        await entry.context!.account.close();
        settleLogoutDrain(entry, profileId, epoch, commandId);
      })().catch((error: unknown) => {
        if (entry.logoutDrain?.state === "busy") throw error;
        if (!admissionHeld && error instanceof AuthorityWriterBusyError) {
          // A held writer lock refuses before the hold is written, so nothing changed and the log out can retry.
          delete entry.logoutDrain; entry.state = "open";
          throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
        }
        if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
        const failure = error instanceof RuntimeCustodyUncertainError ? error : new RuntimeCustodyUncertainError([error]);
        entry.logoutDrain = { state: "failed", epoch, error: failure };
        throw failure;
      });
      entry.logoutDrain = { state: "pending", epoch, completion };
      await completion;
    },
    prepareLogout: (profileId: string, admission: RuntimeAdmission) => {
      const entry = resources.get(profileId)?.ordinary, drain = entry?.logoutDrain;
      if (entry === undefined || entry.admission !== admission || entry.context === undefined || drain?.state !== "ready"
        || machine.readProfileRegistry().sessionGeneration !== drain.epoch) {
        throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: busyCounts(profileId) });
      }
      if (canonicalJsonStringify(entry.context.database.readProfileResourceCustody()) !== canonicalJsonStringify(drain.custody)) {
        // Custody changed after the idle proof: the admission hold stays and the next log out proves idle again.
        entry.logoutDrain = { state: "busy", epoch: drain.epoch, commandId: drain.commandId }; entry.state = "open";
        throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: busyCounts(profileId) });
      }
      admission.assertProfileRuntime();
      const heldAdmission = entry.context.database.authority.runs.admission();
      if (heldAdmission.state !== "draining" || heldAdmission.commandId !== drain.commandId) throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
      const source = entry.context.database.capturePendingLogoutSource();
      entry.logout = { epoch: drain.epoch, source, custody: drain.custody };
      return { source, intentFailed(error: unknown): never {
        const failure = new RuntimeCustodyUncertainError([error]);
        entry.preparation = { state: "failed", error: failure };
        throw failure;
      } };
    },
    activity: {
      busyCounts,
      hasUnquiescedWork: (profileId: string) => {
        const resource = resources.get(profileId), entry = resource?.ordinary;
        if (entry === undefined) {
          const cold = coldLogouts.get(profileId);
          if (cold === undefined) throw new Error("profile-resource-custody-unavailable");
          if (cold.state === "failed") throw cold.error;
          return cold.state !== "ready" || cold.busy !== false;
        }
        if (entry.activity === undefined) throw new Error("profile-resource-custody-unavailable");
        if (entry.preparation?.state === "failed") throw entry.preparation.error;
        if (entry.logout !== undefined) return entry.preparation?.state !== "ready" || entry.logout.busy !== false;
        return entry.activity.hasUnquiescedWork(profileId) || entry.preparation?.state !== "ready";
      },
      requestCancellation: (profileId: string) => {
        const entry = resources.get(profileId)?.ordinary;
        if (entry?.activity === undefined) {
          if (coldLogouts.has(profileId)) return;
          throw new Error("profile-resource-custody-unavailable");
        }
        if (entry.state === "open") entry.state = "closing";
        entry.activity.requestCancellation(profileId);
      },
    },
    closeStorage: (profileId: string, admission: RuntimeAdmission) => {
      const resource = resources.get(profileId), settlement = resource?.settlement;
      if (settlement?.admission === admission) {
        return;
      }
      const entry = resource?.ordinary;
      if (entry === undefined || entry.admission !== admission) {
        if (entry?.context !== undefined && entry.state !== "closed") throw new RuntimeCustodyUncertainError([new Error("profile-resource-owner-mismatch")]);
        return;
      }
      if (entry.context !== undefined && entry.state !== "closed") {
        if (entry.preparation?.state === "failed") throw new RuntimeCustodyUncertainError([entry.preparation.error]);
        if (entry.preparation?.state !== "ready") throw new RuntimeCustodyUncertainError([new Error("profile-account-closure-unproved")]);
        try { entry.context.database.close(); }
        catch (error) { throw new RuntimeCustodyUncertainError([error]); }
        entry.state = "closed";
      }
    },
  };
}
