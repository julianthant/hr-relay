import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../models/intake/wire.js";
import { sameAuthority } from "../app/commands/command-attempt.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import type { DashboardClient } from "../client/index.js";
import { intakeFailureMessage, matchesIntakeView, takeIntakeConfirmation, useIntakeCommands, type IntakeRequest } from "../surfaces/intake/intake-command-model.js";
import { observeResource } from "./async-resource.js";
import { confirmConflicts, disagrees, hasUnconfirmedConflict, retainedConflicts, type IntakeCommandView, type IntakeConflict } from "./intake-retained-attempts.js";
export type IntakeResource =
  | { readonly state: "loading" }
  | { readonly state: "loaded"; readonly session: IntakeSessionWire; readonly stale: boolean }
  | { readonly state: "failed"; readonly message: string; readonly cause: unknown; readonly retained?: IntakeSessionWire };
type IntakeOwner = Readonly<{ commandView: IntakeCommandView; generation: number }>;
type StageTransition = Readonly<{ command: IntakeRequest; version: number }>;
type IntakeSnapshot = { owner?: IntakeOwner | undefined; resource: IntakeResource; checked?: IntakeSessionWire | undefined; stage?: StageTransition | undefined };
type RetainedReads = { view: IntakeCommandView; sessions: Map<string, IntakeSessionWire> };
const retainedReads = new WeakMap<DashboardClient, RetainedReads>();
type SetSnapshot = (update: (current: IntakeSnapshot) => IntakeSnapshot) => IntakeSnapshot;
function displayedSession(resource: IntakeResource): IntakeSessionWire | undefined {
  if (resource.state === "failed") return resource.retained;
  return resource.state === "loaded" ? resource.session : undefined;
}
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
function preferReadback(session: IntakeSessionWire, fetched: IntakeSessionWire | undefined, exact = false): IntakeSessionWire {
  return fetched !== undefined && fetched.expectedVersion >= session.expectedVersion && !(exact && disagrees(session, fetched)) ? fetched : session;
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
function reconcileRead(view: IntakeCommandView, session: IntakeSessionWire, verified: IntakeSessionWire | undefined, conflictFloor = 0): IntakeResource {
  const minimum = Math.max(verified?.expectedVersion ?? 0, conflictFloor);
  if (verified !== undefined && disagrees(session, verified)) {
    takeIntakeConfirmation(view, "conflict");
    const message = "Intake reads disagree at the same session version. Retry reading the session before editing.";
    return failedResource(new Error(message), verified, message);
  }
  if (session.expectedVersion < minimum) {
    return failedResource(new Error(`Intake reload returned version ${session.expectedVersion}, below recorded version ${minimum}`), verified ?? session);
  }
  return { state: "loaded", session, stale: false };
}
function retainedSession(view: IntakeCommandView, fetched: IntakeSessionWire | undefined): IntakeSessionWire | undefined {
  const { client, sessionId, scope, executor } = view;
  if (scope?.client !== client || executor === undefined) return fetched;
  let verified = fetched;
  for (const attempt of executor.retainedAttempts()) {
    const { outcome } = attempt;
    if (!matchesIntakeView(attempt, view) || !sameAuthority(attempt.scope, scope) || outcome?.kind !== "confirmed"
      && (outcome?.kind !== "conflict" || commandAttemptView(outcome).view !== "superseded")) continue;
    verified = preferOutcomeReadback(outcome, sessionId, verified);
  }
  return verified;
}
function preferOutcomeReadback({ kind, readback }: Extract<CommandOutcome, { kind: "confirmed" | "conflict" }>, sessionId: string, fetched: IntakeSessionWire | undefined): IntakeSessionWire {
  if (typeof readback !== "object" || readback === null || !("session" in readback)) throw new Error("Intake command lacks session evidence");
  const session = IntakeSessionWireSchema.parse(readback.session);
  if (session.intakeSessionId !== sessionId) throw new Error("Intake command returned a different session");
  return preferReadback(session, fetched, kind === "confirmed" && !("earlierReceipt" in readback));
}
function readResource(view: IntakeCommandView, session: IntakeSessionWire, conflicts: readonly IntakeConflict[], fetched: IntakeSessionWire | undefined): IntakeResource {
  if (session.intakeSessionId !== view.sessionId) return failedResource(new Error("Intake reload returned a different session"), fetched);
  try {
    const verified = retainedSession(view, fetched);
    const minimum = conflicts.reduce((version, conflict) => Math.max(version, conflict.version ?? 0), 0);
    return reconcileRead(view, session, verified, minimum);
  } catch (cause) {
    return failedResource(new Error("Could not verify the recorded Intake version", { cause }), fetched);
  }
}
type ReadSettlement = Pick<ReturnType<typeof useIntakeCommands>, "problem" | "setProblem"> & { setSnapshot: SetSnapshot };
function acceptSettledRead(owner: IntakeOwner, session: IntakeSessionWire, { setSnapshot, problem, setProblem }: ReadSettlement): boolean {
  const { commandView: view } = owner;
  const conflicts = retainedConflicts(view);
  const read = setSnapshot(current => {
    const fetched = retainedRead(view) ?? displayedSession(current.resource);
    const resource = readResource(view, session, conflicts, fetched);
    const verified = displayedSession(resource);
    if (verified !== undefined) rememberRead(view, verified);
    return { owner, resource, stage: resource.state === "failed" ? current.stage : undefined };
  });
  if (read.resource.state !== "loaded") return false;
  confirmConflicts(conflicts);
  if (problem?.kind !== "conflict") return true;
  if (problem.applied || !conflicts.some(({ version }) => version !== undefined)) return false;
  setProblem(current => current === problem ? null : current);
  return true;
}
function observeIntakeRead(owner: IntakeOwner, acceptRead: (owner: IntakeOwner, session: IntakeSessionWire) => void, setSnapshot: SetSnapshot): () => void {
  const { commandView } = owner;
  const { client, sessionId } = commandView;
  const held = retainedReads.get(client);
  if (held !== undefined && !sameReadAuthority(held.view, commandView)) retainedReads.delete(client);
  setSnapshot(current => ({ owner, resource: refreshing(current, commandView),
    checked: ownsRead(current, commandView) ? current.checked : undefined,
    stage: current.owner?.commandView === commandView ? current.stage : undefined }));
  return observeResource(() => client.intakeSession(sessionId),
    session => acceptRead(owner, session), cause => setSnapshot(current => current.owner !== owner ? current : {
      ...current, resource: failedResource(cause, displayedSession(current.resource)),
    }));
}
function correctionDraft(snapshot: IntakeSnapshot, view: IntakeCommandView, resource: IntakeResource, commandLocked: boolean) {
  const served = displayedSession(resource);
  const checked = served === undefined && ownsRead(snapshot, view) ? snapshot.checked : undefined;
  return { session: served ?? checked ?? (resource.state === "failed" ? retainedRead(view) : undefined), draftOnly: checked !== undefined, canDraftCorrection: !commandLocked && checked !== undefined };
}
export function useIntakeWiringAdapter(client: DashboardClient, sessionId: string, onApplied: (command: IntakeRequest, version: number) => void) {
  const { snapshot, latest, setSnapshot } = useIntakeSnapshot();
  const [generation, setGeneration] = useState(0);
  const stopRead = useRef<(() => void) | undefined>(undefined);
  const publishAfterRead = useRef<((version: number) => void) | undefined>(undefined);
  const adopt: Parameters<typeof useIntakeCommands>[2] = useCallback((session, command, { keepRead, version }) => {
    if (!keepRead) stopRead.current?.();
    const { resource } = setSnapshot(current => adoptRead(current, session, keepRead, command === undefined ? undefined : { command, version }));
    if (resource.state !== "loaded" || resource.stale) return;
    if (keepRead) publishAfterRead.current?.(resource.session.expectedVersion);
    if (command !== undefined && resource.session.expectedVersion === version) onApplied(command, version);
  }, [onApplied, setSnapshot]);
  const refresh = useCallback(() => {
    stopRead.current?.();
    publishAfterRead.current = undefined;
    setGeneration(value => value + 1);
  }, []);
  const { publishConfirmation, clearConfirmation, ...intake } = useIntakeCommands(client, sessionId, adopt, refresh);
  const { commandView, problem, setProblem } = intake;
  const reload = useCallback(() => {
    clearConfirmation();
    setProblem(current => current === problem && current?.kind === "conflict" ? null : current);
    refresh();
  }, [clearConfirmation, problem, refresh, setProblem]);
  const owner = useMemo(() => ({ commandView, generation }), [commandView, generation]);
  const resource = snapshot.owner === owner ? snapshot.resource : refreshing(snapshot, commandView);
  const acceptRead = useEffectEvent((request: IntakeOwner, session: IntakeSessionWire) => {
    const current = latest.current;
    if (request !== owner || current.owner !== owner) return;
    if (!acceptSettledRead(owner, session, { setSnapshot, problem, setProblem })) return;
    if (current.stage?.version === session.expectedVersion && problem?.kind !== "not-sent") onApplied(current.stage.command, current.stage.version);
    publishAfterRead.current = publishConfirmation;
    publishConfirmation(session.expectedVersion);
  });
  useEffect(() => {
    const stop = observeIntakeRead(owner, (request, session) => acceptRead(request, session), setSnapshot);
    stopRead.current = stop;
    return () => {
      publishAfterRead.current = undefined;
      stop();
    };
  }, [owner, setSnapshot]);
  const commandLocked = intake.busy || problem?.kind === "conflict" || hasUnconfirmedConflict(commandView);
  const busy = commandLocked || resource.state !== "loaded" || resource.stale;
  const issue: typeof intake.issue = (session, command, pendingKey) => {
    if (!busy && latest.current === snapshot && resource.session === session) intake.issue(session, command, pendingKey);
  };
  return { ...intake, ...correctionDraft(snapshot, commandView, resource, commandLocked),
    issue, resource, reload, busy, reloading: resource.state === "loaded" && resource.stale };
}
function useIntakeSnapshot() {
  const [snapshot, renderSnapshot] = useState<IntakeSnapshot>({ resource: { state: "loading" } });
  const latest = useRef(snapshot);
  const setSnapshot = useCallback<SetSnapshot>(update => {
    latest.current = update(latest.current);
    renderSnapshot(latest.current);
    return latest.current;
  }, []);
  return { snapshot, latest, setSnapshot };
}
function adoptRead(current: IntakeSnapshot, session: IntakeSessionWire, keepRead: boolean, stage: StageTransition | undefined): IntakeSnapshot {
  const { owner, resource } = current;
  if (owner === undefined || session.intakeSessionId !== owner.commandView.sessionId) throw new Error("Intake command returned a different session");
  const fetched = retainedRead(owner.commandView) ?? displayedSession(resource);
  const conflicting = fetched !== undefined && disagrees(session, fetched);
  const verified = conflicting ? retainedSession(owner.commandView, fetched) ?? fetched : preferReadback(session, fetched);
  rememberRead(owner.commandView, verified);
  if (conflicting) return { owner, resource: reconcileRead(owner.commandView, disagrees(session, verified) ? session : fetched, verified) };
  if (!keepRead || (resource.state === "loaded" && !resource.stale)) return { owner, resource: { state: "loaded", session: verified, stale: false } };
  if (resource.state === "loaded") return { ...current, stage, resource: { ...resource, session: verified } };
  if (resource.state === "failed" && resource.retained !== undefined) return { ...current, stage, resource: { ...resource, retained: verified } };
  return { ...current, stage, checked: verified };
}
