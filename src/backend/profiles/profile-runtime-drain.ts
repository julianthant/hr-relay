import { logoutBlockingWrites } from "../storage/maintenance/profile-custody.js";
import { randomUUID } from "node:crypto";
import type { AssistantDisconnect } from "../../models/profiles/account-deletion-notice.js";
import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { runClaim } from "../../models/run/record.js";
import { lifecycleCommandId, stopPauseCommandId } from "../../rules/commands/lifecycle-command-id.js";
import { requireLifecycleApplied } from "../runs/lifecycle/run-record-service.js";
import { requireStoppedPool } from "../runtime/workers/worker-pool.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { strandedSaves } from "../../rules/write-safety/stranded-saves.js";
import { RuntimeLifetimeLock } from "../storage/admission/lifetime-lock.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { AuthorityWriterBusyError } from "../storage/sqlite/authority-errors.js";
import { RuntimeCustodyUncertainError } from "../storage/maintenance/startup-person-stores.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import type { createProfileSession } from "./profile-session.js";
import type { Owned, Resources, captureSelectedProfileStorage, ProfileRuntimeLogout, composeProfileActivity } from "./profile-runtime.js";

type ActivityInput = Parameters<typeof composeProfileActivity>[0];
type Work = { failures: unknown[]; pending: Promise<void>[]; stopId: string };

async function shutdownWorkers(input: ActivityInput, stopId: string, busy: () => boolean) {
  input.database.withAuthorityTransaction(repositories => {
    if (repositories.runs.admission().state === "open") {
      const runtime = repositories.runtimeConfig.get();
      if (runtime === undefined) throw new Error("application-runtime-unavailable");
      repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: runtime.generation, reason: "shutdown" });
    }
    for (const run of input.database.dashboard.readApplicationActivity().runs) {
      if (run.lifecycle.state === "terminal" || run.lifecycle.state === "parked-write") continue;
      requireLifecycleApplied(input.lifecycle.pause({
        commandId: stopPauseCommandId(root => lifecycleCommandId("shutdown-pause", { stopId, runId: root }), run, runId => repositories.runs.get(runId)),
        runId: run.envelope.runId, expectedVersion: run.version, origin: "shutdown",
      }));
    }
  });
  if ("state" in input.supervisor) {
    if (busy()) throw new Error("profile-resource-closure-unproved");
  } else requireStoppedPool(await input.supervisor.stopAll("shutdown"));
}

function cancelRun(input: ActivityInput, stopId: string, runId: string) {
  const current = input.lifecycle.read(runId);
  if (current.state !== "present") throw new Error("profile-run-custody-unavailable");
  if (current.run.lifecycle.state === "terminal" || current.run.lifecycle.state === "parked-write") return;
  if (current.run.cancelRequested === true) return;
  const standalone = current.run.envelope.parent === undefined
    && input.database.authority.runs.listChildren(current.run.envelope.runId).every(child => child.lifecycle.state === "terminal");
  if (runClaim(current.run) !== undefined && standalone) {
    requireLifecycleApplied(input.lifecycle.transition({
      commandId: randomUUID(), runId: current.run.envelope.runId, expectedVersion: current.run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: input.clock.now().toISOString(),
        errorSummary: `RUN_LOGOUT_CANCELLED: ${ERROR_CATALOG.RUN_LOGOUT_CANCELLED.text}` },
    }));
  } else if (current.run.pause === undefined) {
    requireLifecycleApplied(input.lifecycle.pause({
      commandId: stopPauseCommandId(root => lifecycleCommandId("logout-pause", { stopId, runId: root }), current.run, id => input.database.authority.runs.get(id)),
      runId: current.run.envelope.runId, expectedVersion: current.run.version, origin: "sign-out",
    }));
  }
}

function logoutWorkers(input: ActivityInput, { failures, pending, stopId }: Work, busy: () => boolean) {
  try {
    for (const run of input.database.custody.readProfileResourceCustody().runs) {
      try { cancelRun(input, stopId, run.envelope.runId); }
      catch (error) { failures.push(error); }
    }
  } catch (error) { failures.push(error); }
  try {
    pending.push("state" in input.supervisor
      ? (busy() ? Promise.reject(new Error("profile-resource-closure-unproved")) : Promise.resolve())
      : input.supervisor.stopAll("logout").then(requireStoppedPool));
  } catch (error) { failures.push(error); }
}

export function drainProfileWork(input: ActivityInput, profileId: string, shutdown: boolean, busy: () => boolean) {
  const failures: unknown[] = [], pending: Promise<void>[] = [], stopId = randomUUID();
  for (const activity of input.commandActivities ?? []) {
    try { activity.requestCancellation(profileId); } catch (error) { failures.push(error); }
    try { pending.push(activity.awaitCancellation()); } catch (error) { failures.push(error); }
  }
  if (shutdown) pending.push(shutdownWorkers(input, stopId, busy));
  else logoutWorkers(input, { failures, pending, stopId }, busy);
  return Promise.allSettled(pending).then(results => {
    const errors: unknown[] = [...failures];
    for (const result of results) if (result.status === "rejected") { const reason: unknown = result.reason; errors.push(reason); }
    if (errors.length) throw new AggregateError(errors, shutdown ? "profile-resource-shutdown-unproved" : "profile-resource-drain-unproved");
  });
}


type DrainDependencies = Readonly<{
  machine: RuntimeAdmission;
  resources: Resources;
  initializeOwners: (profileId: string, expected: RuntimeAdmission) => Owned;
  captureSelectedProfileStorage: typeof captureSelectedProfileStorage;
  getSession: () => Pick<ReturnType<typeof createProfileSession>, "prepareCurrentStorage">;
  assertCurrent: (token: string) => void;
}>;
type Boundary = Parameters<ProfileRuntimeLogout["drainForLogout"]>[1];
type DrainProof = Extract<NonNullable<Owned["logoutDrain"]>, { state: "ready" }>;
type DrainIdentity = Pick<DrainProof, "epoch" | "commandId"> & { clearedRevision?: number | undefined };

class DrainBusyRefusal extends ProfileSessionRefusedError {
  constructor(busyCounts: ProfileBusyCounts | undefined, unreadableWriteRunId?: string) {
    super("PROFILE_LOGOUT_BLOCKED", { busyCounts, unreadableWriteRunId });
  }
}

function markBusy(entry: Owned, identity: DrainIdentity, disconnected: boolean): void {
  entry.logoutDrain = { state: "busy", epoch: identity.epoch, commandId: identity.commandId, disconnected, clearedRevision: identity.clearedRevision };
  entry.state = "open";
}

function refuseBusy(entry: Owned, profileId: string, identity: DrainIdentity, disconnected: boolean): never {
  const refusal = new DrainBusyRefusal(entry.activity!.busyCounts(profileId));
  if (disconnected) markBusy(entry, identity, disconnected);
  throw refusal;
}

function assertDrainIdentity(machine: RuntimeAdmission, entry: Owned, profileId: string, { epoch, commandId }: DrainIdentity) {
  entry.admission.assertProfileRuntime();
  const current = machine.readProfileRegistry();
  if (current.sessionGeneration !== epoch || current.activeProfileId !== profileId) throw new Error("profile-logout-drain-owner-changed");
  const heldAdmission = entry.context!.database.authority.runs.admission();
  if (heldAdmission.state !== "draining" || heldAdmission.commandId !== commandId) throw new Error("profile-logout-admission-changed");
}

function captureDrain(machine: RuntimeAdmission, entry: Owned, profileId: string, identity: DrainIdentity & { disconnected?: boolean }): DrainProof {
  assertDrainIdentity(machine, entry, profileId, identity);
  if (entry.activity!.busyCounts(profileId) !== undefined) refuseBusy(entry, profileId, identity, identity.disconnected ?? false);
  return { state: "ready", epoch: identity.epoch, commandId: identity.commandId, custody: entry.context!.database.custody.readProfileResourceCustody() };
}

export function checkDrainCustody(entry: Owned, profileId: string, proof: DrainProof, disconnected: boolean): void {
  if (entry.activity!.busyCounts(profileId) !== undefined || canonicalJsonStringify(entry.context!.database.custody.readProfileResourceCustody()) !== canonicalJsonStringify(proof.custody)) {
    refuseBusy(entry, profileId, proof, disconnected);
  }
  entry.admission.assertProfileRuntime();
  const heldAdmission = entry.context!.database.authority.runs.admission();
  if (heldAdmission.state !== "draining" || heldAdmission.commandId !== proof.commandId) throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
}

async function disconnectDrained(machine: RuntimeAdmission, entry: Owned, profileId: string, input: { identity: DrainIdentity; boundary: Boundary }): Promise<void> {
  const { identity, boundary } = input;
  let proof: DrainProof | undefined;
  let settle: ((assistant: AssistantDisconnect) => void) | undefined;
  const { remoteRevocation } = await entry.context!.account.signOut(async record => {
    if (record?.clearedSignIn) identity.clearedRevision = record.revision;
    else if (identity.clearedRevision !== record?.revision) identity.clearedRevision = undefined;
    const captured = captureDrain(machine, entry, profileId, identity);
    if (boundary !== undefined) await boundary.close();
    return (revocation, signedIn) => {
      assertDrainIdentity(machine, entry, profileId, identity);
      checkDrainCustody(entry, profileId, captured, false);
      entry.context!.database.logout.capturePendingLogoutSource();
      settle = boundary?.commit(revocation === "not-needed" && (signedIn || identity.clearedRevision !== undefined) ? "local" : revocation);
      proof = captured;
    };
  });
  if (proof === undefined) throw new Error("profile-logout-disconnect-boundary-unproved");
  await entry.context!.account.close();
  entry.logoutDrain = proof;
  if (remoteRevocation === "confirmed") settle?.(remoteRevocation);
}

export async function drainForLogout(state: DrainDependencies, token: string, boundary?: Boundary): Promise<void> {
  const { machine, resources, getSession, captureSelectedProfileStorage, initializeOwners, assertCurrent } = state;
  const available = getSession().prepareCurrentStorage(token);
  if (available.state !== "available") throw new ProfileSessionRefusedError(available.code);
  const selected = captureSelectedProfileStorage(machine);
  const profileId = selected.profileId, held = resources.get(profileId)?.ordinary;
  if (held === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  const drain = held.logoutDrain;
  if (drain !== undefined) {
    if (drain.epoch !== selected.epoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    if (drain.state === "failed") throw drain.error;
    if (drain.state === "pending") await drain.completion;
    if (drain.state === "busy") await startDrain(state, initializeOwners(profileId, held.admission), profileId, { epoch: selected.epoch, boundary, retry: drain });
    return;
  }
  assertCurrent(token);
  await startDrain(state, initializeOwners(profileId, held.admission), profileId, { epoch: selected.epoch, boundary });
}

function holdLogoutAdmission(entry: Owned, profileId: string, commandId: string): void {
  const { database } = entry.context!;
  database.withAuthorityTransaction(repositories => {
    const facts = database.custody.readProfileResourceCustody();
    const { runs, unreadableWriteRunIds } = facts;
    const claimed = new Set<string>(runs.filter(run => runClaim(run) !== undefined).map(run => run.envelope.runId));
    const blocking = logoutBlockingWrites(facts);
    if (unreadableWriteRunIds !== undefined || blocking.some(intent => intent.status === "retryable") || strandedSaves(blocking, claimed) > 0) {
      throw new DrainBusyRefusal(entry.activity!.busyCounts(profileId), unreadableWriteRunIds?.[0]);
    }
    const runtime = repositories.runtimeConfig.get();
    if (runtime === undefined) throw new Error("application-runtime-unavailable");
    repositories.runs.holdAdmission({ commandId, runtimeGeneration: runtime.generation, reason: "logout" });
  });
}

function startDrain(state: DrainDependencies, entry: Owned, profileId: string, input: { epoch: number; boundary: Boundary; retry?: Extract<NonNullable<Owned["logoutDrain"]>, { state: "busy" }> }): Promise<void> {
  const { machine } = state, { epoch, boundary, retry } = input;
  entry.state = "closing";
  let admissionHeld = retry !== undefined;
  const commandId = retry?.commandId ?? randomUUID();
  const identity = { epoch, commandId, clearedRevision: retry?.clearedRevision };
  const completion = (async () => {
    if (retry !== undefined) await Promise.resolve();
    if (retry === undefined) {
      holdLogoutAdmission(entry, profileId, commandId);
      admissionHeld = true;
      entry.activity!.requestCancellation(profileId);
      await entry.activity!.awaitCancellation();
      const lifetime = machine.lifetime;
      if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-controller-required");
      await lifetime.awaitOwnedChildrenClosed();
    }
    if (retry?.disconnected) {
      entry.logoutDrain = captureDrain(machine, entry, profileId, { ...identity, disconnected: true });
      return;
    }
    await disconnectDrained(machine, entry, profileId, { identity, boundary });
  })().catch((error: unknown) => {
    if (!admissionHeld && (error instanceof DrainBusyRefusal || error instanceof AuthorityWriterBusyError)) {
      delete entry.logoutDrain;
      entry.state = "open";
      throw error instanceof DrainBusyRefusal ? error : new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
    }
    if (error instanceof DrainBusyRefusal) {
      markBusy(entry, identity, retry?.disconnected ?? false);
      throw error;
    }
    if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); entry.admission.retainSourceClosure(error); }
    const failure = error instanceof RuntimeCustodyUncertainError ? error : new RuntimeCustodyUncertainError([error]);
    entry.logoutDrain = { state: "failed", epoch, error: failure };
    if (error instanceof ProfileSessionRefusedError) throw error;
    throw failure;
  });
  entry.logoutDrain = { state: "pending", epoch, completion };
  return completion;
}
