import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../models/intake/wire.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sameAuthority } from "../app/commands/command-attempt.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import type { DashboardClient } from "../client/index.js";
import { intakeFailureMessage, useIntakeCommands, type IntakeRequest } from "../surfaces/intake/intake-command-model.js";
import { observeResource } from "./async-resource.js";
export type IntakeResource =
  | { readonly state: "loading" }
  | { readonly state: "loaded"; readonly session: IntakeSessionWire; readonly stale: boolean }
  | { readonly state: "failed"; readonly message: string; readonly cause: unknown; readonly retained?: IntakeSessionWire };
type IntakeCommandView = ReturnType<typeof useIntakeCommands>["commandView"];
type IntakeOwner = Readonly<{ commandView: IntakeCommandView; generation: number }>;
type IntakeSnapshot = { owner?: IntakeOwner | undefined; resource: IntakeResource; checked?: IntakeSessionWire | undefined };
type RetainedReads = { view: IntakeCommandView; sessions: Map<string, IntakeSessionWire> };
type IntakeConflict = { outcome: Extract<CommandOutcome, { kind: "conflict" }>; version: number | undefined };
const retainedReads = new WeakMap<DashboardClient, RetainedReads>();
const reloadedConflicts = new WeakSet<CommandOutcome>();
function displayedSession(resource: IntakeResource): IntakeSessionWire | undefined {
  if (resource.state === "failed") return resource.retained;
  return resource.state === "loaded" ? resource.session : undefined;
}
const adoptedVersion = ({ resource, checked }: IntakeSnapshot) => (displayedSession(resource) ?? checked)?.expectedVersion;
const ownsRead = ({ owner }: IntakeSnapshot, view: IntakeCommandView) =>
  owner?.commandView.sessionId === view.sessionId && sameReadAuthority(owner.commandView, view);
function refreshing(snapshot: IntakeSnapshot, view: IntakeCommandView): IntakeResource {
  const session = ownsRead(snapshot, view) ? displayedSession(snapshot.resource)
    ?? (snapshot.checked === undefined ? retainedRead(view) : undefined) : undefined;
  return session === undefined ? { state: "loading" } : { state: "loaded", session, stale: true };
}
function failedResource(cause: unknown, retained?: IntakeSessionWire, message = intakeFailureMessage()): IntakeResource {
  return { state: "failed", message, cause, ...(retained === undefined ? {} : { retained }) };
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
function preferReadback(session: IntakeSessionWire, fetched: IntakeSessionWire | undefined): IntakeSessionWire {
  return fetched !== undefined && fetched.expectedVersion >= session.expectedVersion && !disagrees(session, fetched) ? fetched : session;
}
function sameReadAuthority(previous: IntakeCommandView, view: IntakeCommandView): boolean {
  return previous === view || (view.scope?.client === view.client && previous.executor === view.executor
    && sameAuthority(previous.scope, view.scope));
}
function retainedRead(view: IntakeCommandView): IntakeSessionWire | undefined {
  const retained = retainedReads.get(view.client);
  return retained !== undefined && sameReadAuthority(retained.view, view) ? retained.sessions.get(view.sessionId) : undefined;
}
function rememberRead(view: IntakeCommandView, session: IntakeSessionWire): void {
  if (view.scope?.client !== view.client || view.executor === undefined) return;
  const retained = retainedReads.get(view.client);
  const sessions = retained !== undefined && sameReadAuthority(retained.view, view) ? retained.sessions : new Map<string, IntakeSessionWire>();
  sessions.set(view.sessionId, session);
  retainedReads.set(view.client, { view, sessions });
}
function reconcileRead(session: IntakeSessionWire, verified: IntakeSessionWire | undefined, conflictVersion = 0): IntakeResource {
  const minimum = Math.max(verified?.expectedVersion ?? 0, conflictVersion);
  if (verified !== undefined && disagrees(session, verified)) {
    const message = "Intake reads disagree at the same session version. Retry reading the session before editing.";
    return failedResource(new Error(message), verified, message);
  }
  if (session.expectedVersion < minimum) {
    const retained = verified !== undefined && verified.expectedVersion >= session.expectedVersion ? verified : session;
    return failedResource(new Error(`Intake reload returned version ${session.expectedVersion}, below recorded version ${minimum}`), retained);
  }
  return { state: "loaded", session, stale: false };
}
function retainedSession({ client, sessionId, scope, executor }: IntakeCommandView, fetched: IntakeSessionWire | undefined): IntakeSessionWire | undefined {
  if (scope?.client !== client || executor === undefined) return fetched;
  let verified = fetched;
  for (const { request, outcome, scope: originalScope } of executor.retainedAttempts()) {
    if (request.family !== "intake" || request.target.intakeSessionId !== sessionId || !sameAuthority(originalScope, scope)) continue;
    if (outcome?.kind !== "confirmed" && (outcome?.kind !== "conflict" || commandAttemptView(outcome).view !== "superseded")) continue;
    verified = preferReadback(readbackSession(outcome, sessionId), verified);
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
function readbackSession({ readback }: Extract<CommandOutcome, { kind: "confirmed" | "conflict" }>, sessionId: string): IntakeSessionWire {
  if (typeof readback !== "object" || readback === null || !("session" in readback)) {
    throw new Error("Intake command lacks session evidence");
  }
  const session = IntakeSessionWireSchema.parse(readback.session);
  if (session.intakeSessionId !== sessionId) throw new Error("Intake command returned a different session");
  return session;
}
function readResource(view: IntakeCommandView, session: IntakeSessionWire, conflicts: readonly IntakeConflict[], fetched: IntakeSessionWire | undefined): IntakeResource {
  if (session.intakeSessionId !== view.sessionId) return failedResource(new Error("Intake reload returned a different session"), fetched);
  try {
    const verified = retainedSession(view, fetched);
    const minimum = conflicts.reduce((version, conflict) => Math.max(version, conflict.version ?? 0), 0);
    return reconcileRead(session, verified, minimum);
  } catch (cause) {
    return failedResource(new Error("Could not verify the recorded Intake version", { cause }), fetched);
  }
}
function settleRead(current: IntakeSnapshot, owner: IntakeOwner, session: IntakeSessionWire, clearConflict: () => void): IntakeSnapshot {
  const { commandView } = owner;
  const conflicts = retainedConflicts(commandView);
  const resource = readResource(commandView, session, conflicts, retainedRead(commandView) ?? displayedSession(current.resource));
  const retained = displayedSession(resource);
  if (retained !== undefined) rememberRead(commandView, retained);
  if (resource.state === "loaded" && conflicts.some(({ outcome }) => !reloadedConflicts.has(outcome))) {
    for (const { outcome } of conflicts) reloadedConflicts.add(outcome);
    clearConflict();
  }
  return { owner, resource };
}
function correctionDraft(snapshot: IntakeSnapshot, view: IntakeCommandView, resource: IntakeResource, commandLocked: boolean) {
  const served = displayedSession(resource);
  const checked = served === undefined && ownsRead(snapshot, view) ? snapshot.checked : undefined;
  const retained = resource.state === "failed" ? retainedRead(view) : undefined;
  return { session: served ?? checked ?? retained, draftOnly: checked !== undefined, canDraftCorrection: !commandLocked && checked !== undefined };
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
  const adopt = useCallback((session: IntakeSessionWire, command?: IntakeRequest, settledVersion: number = session.expectedVersion) => {
    setSnapshot(adoptRead(latest.current, session));
    if (command !== undefined && adoptedVersion(latest.current) === settledVersion) onApplied(command);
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
  const owner = useMemo(() => ({ commandView, generation }), [commandView, generation]);
  const resource = snapshot.owner === owner ? snapshot.resource : refreshing(snapshot, commandView);
  const acceptRead = useEffectEvent((request: IntakeOwner, session: IntakeSessionWire) => {
    if (request !== owner || latest.current.owner !== owner) return;
    const clearConflict = () => setProblem(current => current === problem && current?.kind === "conflict" && !current.applied ? null : current);
    setSnapshot(settleRead(latest.current, owner, session, clearConflict));
  });
  useEffect(() => {
    const held = retainedReads.get(client);
    if (held !== undefined && !sameReadAuthority(held.view, owner.commandView)) retainedReads.delete(client);
    const current = latest.current;
    setSnapshot({ owner, resource: refreshing(current, owner.commandView),
      checked: ownsRead(current, owner.commandView) ? current.checked : undefined });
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
    if (!busy && latest.current === snapshot && resource.session === session) commands.issue(session, command, pendingKey);
  };
  return { ...commands, ...correctionDraft(snapshot, commandView, resource, commandLocked), issue, resource, reload, reloading: resource.state === "loaded" && resource.stale, busy };
}
function adoptRead(current: IntakeSnapshot, session: IntakeSessionWire): IntakeSnapshot {
  const view = current.owner?.commandView;
  if (view === undefined || session.intakeSessionId !== view.sessionId) throw new Error("Intake command returned a different session");
  const { resource } = current;
  const fetched = retainedRead(view) ?? displayedSession(resource);
  const verified = preferReadback(session, fetched);
  rememberRead(view, verified);
  if (resource.state === "loaded") {
    const next = resource.stale ? { ...resource, session: verified }
      : reconcileRead(fetched?.expectedVersion === session.expectedVersion ? fetched : verified, verified);
    return { owner: current.owner, resource: next };
  }
  if (resource.state === "failed" && resource.retained !== undefined) return { ...current, resource: { ...resource, retained: verified } };
  return { ...current, checked: verified };
}
