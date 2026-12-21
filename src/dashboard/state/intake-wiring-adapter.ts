import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from "react";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../models/intake/wire.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sameAuthority, sameScope } from "../app/commands/command-attempt.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import type { DashboardClient } from "../client/index.js";
import { intakeCheckScope, intakeFailureMessage, useIntakeCommands, type IntakeRequest } from "../surfaces/intake/intake-command-model.js";
import { observeResource } from "./async-resource.js";

export type IntakeResource =
  | { readonly state: "loading" }
  | { readonly state: "loaded"; readonly session: IntakeSessionWire; readonly stale: boolean }
  | { readonly state: "failed"; readonly message: string; readonly cause: unknown; readonly retained?: IntakeSessionWire };
type IntakeCommandView = ReturnType<typeof useIntakeCommands>["commandView"];
interface IntakeOwner { readonly client: DashboardClient; readonly sessionId: string; readonly commandView: IntakeCommandView; readonly generation: number }
type IntakeConflict = { outcome: Extract<CommandOutcome, { kind: "conflict" }>; version: number | undefined };
type IntakeSnapshot = { owner?: IntakeOwner | undefined; resource: IntakeResource; checked?: IntakeSessionWire };
const confirmedConflicts = new WeakSet<CommandOutcome>();
function displayedSession(resource: IntakeResource): IntakeSessionWire | undefined {
  if (resource.state === "failed") return resource.retained;
  return resource.state === "loaded" ? resource.session : undefined;
}
function refreshing(snapshot: IntakeSnapshot, owner: IntakeOwner): IntakeResource {
  if (snapshot.owner?.client !== owner.client || snapshot.owner.sessionId !== owner.sessionId) return { state: "loading" };
  const previous = snapshot.owner.commandView.scope;
  const next = owner.commandView.scope;
  if (previous !== next && (previous === undefined || !sameAuthority(next, previous))) return { state: "loading" };
  const session = displayedSession(snapshot.resource);
  return session === undefined ? { state: "loading" } : { state: "loaded", session, stale: true };
}
function failedRead(current: IntakeSnapshot, owner: IntakeOwner, cause: unknown): IntakeSnapshot {
  if (current.owner !== owner) return current;
  const retained = displayedSession(current.resource);
  return { ...current, resource: { state: "failed", message: intakeFailureMessage(), cause,
    ...(retained === undefined ? {} : { retained }) } };
}
function newestSession(session: IntakeSessionWire, other: IntakeSessionWire | undefined): IntakeSessionWire {
  return other !== undefined && other.expectedVersion > session.expectedVersion ? other : session;
}
function durableFacts(session: IntakeSessionWire): unknown {
  const { workflow, artifact, sourceName = null, workbookSource = null, state, sheet, headerRowIndex, bindings, constants,
    corrections, exclusions, validation, createdAt, updatedAt, reservedManifestId = null, comparisonManifestId = null,
    intakeManifestId = null, manifest = null } = session;
  return { workflow, artifact, sourceName, workbookSource, state, sheet, headerRowIndex, bindings, constants,
    corrections, exclusions, validation: validation.state === "none" ? validation
      : { state: validation.state, validatedAt: validation.validatedAt, readAt: validation.readAt },
    createdAt, updatedAt, reservedManifestId, comparisonManifestId, intakeManifestId, manifest };
}

function reconcileRead(session: IntakeSessionWire, verified: IntakeSessionWire | undefined): IntakeResource {
  if (verified?.expectedVersion === session.expectedVersion && verified.intakeSessionId === session.intakeSessionId
    && canonicalJsonStringify(durableFacts(verified)) !== canonicalJsonStringify(durableFacts(session))) {
    const message = "Intake reads disagree at the same session version. Retry reading the session before editing.";
    return { state: "failed", message, cause: new Error(message), retained: verified };
  }
  return { state: "loaded", session: newestSession(session, verified), stale: false };
}

function retainedCheck({ client, sessionId, scope, executor }: IntakeCommandView): IntakeSessionWire | undefined {
  if (scope?.client !== client || executor === undefined) return undefined;
  let verified: IntakeSessionWire | undefined;
  for (const { request, outcome } of executor.retainedAttempts()) {
    if (!("family" in request) || request.family !== "intake" || request.target.intakeSessionId !== sessionId || outcome?.kind !== "confirmed"
      || !sameScope(intakeCheckScope(executor, request.commandId), scope)) continue;
    const { readback } = outcome;
    if (typeof readback !== "object" || readback === null || !("session" in readback)) throw new Error("Intake Check lacks session evidence");
    verified = newestSession(IntakeSessionWireSchema.parse(readback.session), verified);
  }
  return verified;
}

function retainedConflicts({ client, sessionId, scope, executor }: IntakeCommandView): IntakeConflict[] {
  if (scope?.client !== client || executor === undefined) return [];
  return executor.retainedAttempts().flatMap<IntakeConflict>(({ request, outcome, scope: originalScope }) => {
    if (!("family" in request) || request.family !== "intake" || request.target.intakeSessionId !== sessionId) return [];
    if (outcome?.kind !== "conflict" || !sameAuthority(scope, originalScope)) return [];
    const view = commandAttemptView(outcome);
    if (view.view === "superseded") return [{ outcome, version: undefined }];
    return view.view === "conflict" && view.currentVersion !== undefined && !confirmedConflicts.has(outcome)
      ? [{ outcome, version: view.currentVersion }] : [];
  });
}

function conflictVersion({ outcome, version }: IntakeConflict, sessionId: string): number {
  if (version !== undefined) return version;
  const { readback } = outcome;
  if (typeof readback !== "object" || readback === null || !("session" in readback)) {
    throw new Error("Superseded Intake save lacks session evidence");
  }
  const session = IntakeSessionWireSchema.parse(readback.session);
  if (session.intakeSessionId !== sessionId) throw new Error("Superseded Intake save returned a different session");
  return session.expectedVersion;
}

function settledRead(current: IntakeSnapshot, owner: IntakeOwner, session: IntakeSessionWire, conflicts: readonly IntakeConflict[]): IntakeSnapshot {
  if (session.intakeSessionId !== owner.sessionId) {
    return failedRead(current, owner, new Error("Intake reload returned a different session"));
  }
  try {
    const minimum = conflicts.reduce((version, conflict) => Math.max(version, conflictVersion(conflict, owner.sessionId)), 0);
    if (session.expectedVersion < minimum) {
      return failedRead(current, owner, new Error(`Intake reload returned version ${session.expectedVersion}, below recorded version ${minimum}`));
    }
  } catch (cause) {
    return failedRead(current, owner, new Error("Could not verify the recorded Intake version", { cause }));
  }
  const verified = retainedCheck(owner.commandView);
  const checked = current.checked === undefined ? verified : newestSession(current.checked, verified);
  return { owner, resource: reconcileRead(session, checked) };
}
function observeIntakeRead(
  owner: IntakeOwner,
  acceptRead: (owner: IntakeOwner, session: IntakeSessionWire) => void,
  setSnapshot: (update: (current: IntakeSnapshot) => IntakeSnapshot) => void,
  publishAfterRead: RefObject<(() => void) | undefined>,
): () => void {
  setSnapshot(current => ({
    owner, resource: refreshing(current, owner),
    ...(current.owner?.commandView === owner.commandView && current.checked !== undefined ? { checked: current.checked } : {}),
  }));
  const stop = observeResource(() => owner.client.intakeSession(owner.sessionId),
    session => acceptRead(owner, session),
    cause => setSnapshot(current => failedRead(current, owner, cause)));
  return () => {
    publishAfterRead.current = undefined;
    stop();
  };
}

export function useIntakeWiringAdapter(client: DashboardClient, sessionId: string, onApplied: (command: IntakeRequest) => void) {
  const { snapshot, latest, setSnapshot } = useIntakeSnapshot();
  const [generation, setGeneration] = useState(0);
  const stopRead = useRef<(() => void) | undefined>(undefined);
  const publishAfterRead = useRef<(() => void) | undefined>(undefined);
  const adopt = useCallback((session: IntakeSessionWire, command?: IntakeRequest, keepRead = false) => {
    if (!keepRead) stopRead.current?.();
    const { resource } = setSnapshot(current => adoptRead(current, session, keepRead));
    if (keepRead && resource.state === "loaded" && !resource.stale) publishAfterRead.current?.();
    if (command !== undefined) onApplied(command);
  }, [onApplied, setSnapshot]);
  const refresh = useCallback(() => {
    stopRead.current?.();
    setGeneration(value => value + 1);
  }, []);
  const commands = useIntakeCommands(client, sessionId, adopt, refresh);
  const { publishConfirmation, ...intake } = commands;
  const { commandView, problem, setProblem } = intake;
  const reload = useCallback(() => {
    setProblem(current => current === problem && current?.kind === "conflict" ? null : current);
    refresh();
  }, [problem, refresh, setProblem]);
  const owner = useMemo(() => ({ client, sessionId, commandView, generation }), [client, sessionId, commandView, generation]);
  const resource = snapshot.owner === owner ? snapshot.resource : refreshing(snapshot, owner);
  const acceptRead = useEffectEvent((request: IntakeOwner, session: IntakeSessionWire) => {
    if (request !== owner || latest.current.owner !== owner) return;
    const conflicts = retainedConflicts(commandView);
    const read = setSnapshot(current => settledRead(current, owner, session, conflicts));
    if (read.resource.state !== "loaded") return;
    for (const { outcome } of conflicts) confirmedConflicts.add(outcome);
    if (problem?.kind === "conflict") {
      if (problem.applied || !conflicts.some(({ version }) => version !== undefined)) return;
      setProblem(current => current === problem ? null : current);
    }
    publishAfterRead.current = publishConfirmation;
    publishConfirmation();
  });
  useEffect(() => {
    const dispose = observeIntakeRead(owner, (request, session) => acceptRead(request, session), setSnapshot, publishAfterRead);
    stopRead.current = dispose;
    return dispose;
  }, [owner, setSnapshot]);
  const busy = commands.busy || problem?.kind === "conflict" || resource.state !== "loaded" || resource.stale
    || retainedConflicts(commandView).some(({ outcome }) => !confirmedConflicts.has(outcome));
  const issue: typeof commands.issue = (session, command, pendingKey) => {
    if (!busy && resource.session === session) commands.issue(session, command, pendingKey);
  };
  return { ...intake, issue, resource, session: displayedSession(resource), reload, reloading: resource.state === "loaded" && resource.stale, busy };
}

function useIntakeSnapshot() {
  const [snapshot, renderSnapshot] = useState<IntakeSnapshot>({ resource: { state: "loading" } });
  const latest = useRef(snapshot);
  const setSnapshot = useCallback((update: (current: IntakeSnapshot) => IntakeSnapshot) => {
    latest.current = update(latest.current);
    renderSnapshot(latest.current);
    return latest.current;
  }, []);
  return { snapshot, latest, setSnapshot };
}

function adoptRead(current: IntakeSnapshot, session: IntakeSessionWire, keepRead: boolean): IntakeSnapshot {
  if (keepRead) {
    const { resource } = current;
    if (resource.state !== "loaded" || resource.stale) return { ...current, checked: newestSession(session, current.checked) };
    return { ...current, resource: reconcileRead(resource.session, session) };
  }
  return { owner: current.owner, resource: { state: "loaded",
    session: newestSession(session, displayedSession(current.resource)), stale: false } };
}
