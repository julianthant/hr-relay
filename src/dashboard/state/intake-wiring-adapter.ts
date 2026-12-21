import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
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

type IntakeSnapshot = { owner?: IntakeOwner | undefined; resource: IntakeResource; checked?: IntakeSessionWire | undefined };
type ReadDisagreement = { view: IntakeCommandView; session: IntakeSessionWire };
type IntakeConflict = { outcome: Extract<CommandOutcome, { kind: "conflict" }>; version: number | undefined };
const disagreements = new WeakMap<object, Map<string, ReadDisagreement>>();
const reloadedConflicts = new WeakSet<CommandOutcome>();
function displayedSession(resource: IntakeResource): IntakeSessionWire | undefined {
  if (resource.state === "failed") return resource.retained;
  return resource.state === "loaded" ? resource.session : undefined;
}
function refreshing(snapshot: IntakeSnapshot, owner: IntakeOwner): IntakeResource {
  const session = snapshot.owner?.client === owner.client && snapshot.owner.sessionId === owner.sessionId
    ? displayedSession(snapshot.resource) : undefined;
  return session === undefined ? { state: "loading" } : { state: "loaded", session, stale: true };
}
function failedResource(cause: unknown, retained?: IntakeSessionWire, message = intakeFailureMessage()): IntakeResource {
  return { state: "failed", message, cause, ...(retained === undefined ? {} : { retained }) };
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
function disagrees(session: IntakeSessionWire, verified: IntakeSessionWire): boolean {
  return verified.expectedVersion === session.expectedVersion && verified.intakeSessionId === session.intakeSessionId
    && canonicalJsonStringify(durableFacts(verified)) !== canonicalJsonStringify(durableFacts(session));
}
function disagreementFor(view: IntakeCommandView) {
  const { scope, client, sessionId, executor } = view;
  if (scope?.client !== client || executor === undefined) return undefined;
  const entries = disagreements.get(scope.dayRequest) ?? new Map<string, ReadDisagreement>();
  const held = entries.get(sessionId);
  return { entries, key: scope.dayRequest, held: held !== undefined && held.view.executor === executor
    && sameScope(held.view.scope, scope) ? held.session : undefined };
}
function reconcileRead(view: IntakeCommandView, session: IntakeSessionWire, verified: IntakeSessionWire | undefined, fresh: boolean): IntakeResource {
  const record = disagreementFor(view);
  const held = record?.held;
  const blocked = held !== undefined && (!fresh || session.expectedVersion < held.expectedVersion || disagrees(session, held))
    ? held : verified !== undefined && disagrees(session, verified) ? verified : undefined;
  if (blocked === undefined) {
    if (record !== undefined && held !== undefined) record.entries.delete(view.sessionId);
    return { state: "loaded", session: newestSession(session, verified), stale: false };
  }
  if (record !== undefined) {
    record.entries.set(view.sessionId, { view, session: blocked });
    disagreements.set(record.key, record.entries);
  }
  const message = "Intake reads disagree at the same session version. Retry reading the session before editing.";
  return failedResource(new Error(message), blocked, message);
}
function retainedCheck({ client, sessionId, scope, executor }: IntakeCommandView): IntakeSessionWire | undefined {
  if (scope?.client !== client || executor === undefined) return undefined;
  let verified: IntakeSessionWire | undefined;
  for (const { request, outcome } of executor.retainedAttempts()) {
    if (request.family !== "intake" || request.target.intakeSessionId !== sessionId || outcome?.kind !== "confirmed"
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
    return view.view === "conflict" && view.currentVersion !== undefined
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
function reloadMismatch(session: IntakeSessionWire, owner: IntakeOwner, conflicts: readonly IntakeConflict[]): Error | undefined {
  if (session.intakeSessionId !== owner.sessionId) return new Error("Intake reload returned a different session");
  try {
    const minimum = conflicts.reduce((version, conflict) => Math.max(version, conflictVersion(conflict, owner.sessionId)), 0);
    if (session.expectedVersion < minimum) {
      return new Error(`Intake reload returned version ${session.expectedVersion}, below recorded version ${minimum}`);
    }
  } catch (cause) {
    return new Error("Could not verify the recorded Intake version", { cause });
  }
  return undefined;
}
function settleRead(current: IntakeSnapshot, owner: IntakeOwner, session: IntakeSessionWire, clearConflict: () => void): IntakeSnapshot {
  const conflicts = retainedConflicts(owner.commandView);
  const mismatch = reloadMismatch(session, owner, conflicts);
  if (mismatch !== undefined) return { ...current, resource: failedResource(mismatch, displayedSession(current.resource)) };
  const verified = retainedCheck(owner.commandView);
  const resource = reconcileRead(owner.commandView, session, current.checked === undefined ? verified : newestSession(current.checked, verified), true);
  if (resource.state === "loaded" && conflicts.some(({ outcome }) => !reloadedConflicts.has(outcome))) {
    for (const { outcome } of conflicts) reloadedConflicts.add(outcome);
    clearConflict();
  }
  return { owner, resource };
}
function correctionDraft(snapshot: IntakeSnapshot, view: IntakeCommandView, resource: IntakeResource, commandLocked: boolean) {
  const served = displayedSession(resource);
  const checked = snapshot.owner?.commandView === view && served === undefined && disagreementFor(view)?.held === undefined
    ? snapshot.checked : undefined;
  return { session: served ?? checked, draftOnly: checked !== undefined, canDraftCorrection: !commandLocked && checked !== undefined };
}
export function useIntakeWiringAdapter(client: DashboardClient, sessionId: string, onApplied: (command: IntakeRequest) => void) {
  const [snapshot, renderSnapshot] = useState<IntakeSnapshot>({ resource: { state: "loading" } });
  const latest = useRef(snapshot);
  const setSnapshot = useCallback((next: IntakeSnapshot) => {
    latest.current = next;
    renderSnapshot(next);
  }, []);
  const [generation, setGeneration] = useState(0);
  const stopRead = useRef<(() => void) | undefined>(undefined);
  const adopt = useCallback((session: IntakeSessionWire, command?: IntakeRequest, keepRead = false) => {
    if (!keepRead) stopRead.current?.();
    setSnapshot(adoptRead(latest.current, session, keepRead));
    if (command !== undefined) onApplied(command);
  }, [onApplied, setSnapshot]);
  const refresh = useCallback(() => {
    stopRead.current?.();
    setGeneration(value => value + 1);
  }, []);
  const commands = useIntakeCommands(client, sessionId, adopt, refresh);
  const { commandView, problem, setProblem } = commands;
  const reload = useCallback(() => {
    setProblem(current => current === problem && current?.kind === "conflict" ? null : current);
    refresh();
  }, [problem, refresh, setProblem]);
  const owner = useMemo(() => ({ client, sessionId, commandView, generation }), [client, sessionId, commandView, generation]);
  const resource = snapshot.owner === owner ? snapshot.resource : refreshing(snapshot, owner);
  const acceptRead = useEffectEvent((request: IntakeOwner, session: IntakeSessionWire) => {
    if (request !== owner || latest.current.owner !== owner) return;
    setSnapshot(settleRead(latest.current, owner, session, () => {
      setProblem(current => current === problem && current?.kind === "conflict" && !current.applied ? null : current);
    }));
  });

  useEffect(() => {
    const current = latest.current;
    setSnapshot({ owner, resource: refreshing(current, owner),
      checked: current.owner?.commandView === owner.commandView ? current.checked : undefined });
    const stop = observeResource(() => client.intakeSession(sessionId), session => acceptRead(owner, session), cause => {
      const pending = latest.current;
      if (pending.owner === owner) setSnapshot({ ...pending, resource: failedResource(cause, displayedSession(pending.resource)) });
    });
    stopRead.current = stop;
    return stop;
  }, [client, sessionId, owner, setSnapshot]);

  const commandLocked = commands.busy || problem?.kind === "conflict" || retainedConflicts(commandView).some(({ outcome }) => !reloadedConflicts.has(outcome));
  const busy = commandLocked || resource.state !== "loaded" || resource.stale;
  const issue: typeof commands.issue = (session, command, pendingKey) => {
    if (!busy && resource.session === session) commands.issue(session, command, pendingKey);
  };
  return { ...commands, ...correctionDraft(snapshot, commandView, resource, commandLocked), issue, resource, reload, reloading: resource.state === "loaded" && resource.stale, busy };
}

function adoptRead(current: IntakeSnapshot, session: IntakeSessionWire, keepRead: boolean): IntakeSnapshot {
  if (keepRead) {
    const { resource } = current;
    if (current.owner === undefined || resource.state !== "loaded" || resource.stale) return { ...current, checked: session };
    return { ...current, resource: reconcileRead(current.owner.commandView, resource.session, session, false) };
  }
  return { owner: current.owner, resource: { state: "loaded",
    session: newestSession(session, displayedSession(current.resource)), stale: false } };
}
