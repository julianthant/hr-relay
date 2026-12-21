import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from "react";
import type { IntakeSessionWire } from "../../models/intake/wire.js";
import { sameAuthority, sameScope } from "../app/commands/command-attempt.js";
import type { DashboardClient } from "../client/index.js";
import { intakeFailureMessage, useIntakeCommands, type IntakeRequest } from "../surfaces/intake/intake-command-model.js";
import { observeResource } from "./async-resource.js";
import {
  confirmConflicts,
  conflictVersion,
  disagrees,
  hasUnconfirmedConflict,
  newestSession,
  retainedCheck,
  retainedConflicts,
  type IntakeCommandView,
  type IntakeConflict,
} from "./intake-retained-attempts.js";

export type IntakeResource =
  | { readonly state: "loading" }
  | { readonly state: "loaded"; readonly session: IntakeSessionWire; readonly stale: boolean }
  | { readonly state: "failed"; readonly message: string; readonly cause: unknown; readonly retained?: IntakeSessionWire };

type SnapshotUpdate = (current: IntakeSnapshot) => IntakeSnapshot;
type SetSnapshot = (update: SnapshotUpdate) => IntakeSnapshot;

interface IntakeOwner {
  readonly client: DashboardClient;
  readonly sessionId: string;
  readonly commandView: IntakeCommandView;
  readonly generation: number;
}

type IntakeSnapshot = {
  owner?: IntakeOwner | undefined;
  resource: IntakeResource;
  checked?: IntakeSessionWire | undefined;
};

type ReadDisagreement = {
  view: IntakeCommandView;
  session: IntakeSessionWire;
};

const disagreements = new WeakMap<object, Map<string, ReadDisagreement>>();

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
function failedResource(cause: unknown, retained?: IntakeSessionWire, message = intakeFailureMessage()): IntakeResource {
  return { state: "failed", message, cause, ...(retained === undefined ? {} : { retained }) };
}
function failedRead(current: IntakeSnapshot, owner: IntakeOwner, cause: unknown): IntakeSnapshot {
  return current.owner === owner ? { ...current, resource: failedResource(cause, displayedSession(current.resource)) } : current;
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
  if (record !== undefined) disagreements.set(record.key, record.entries.set(view.sessionId, { view, session: blocked }));
  const message = "Intake reads disagree at the same session version. Retry reading the session before editing.";
  return failedResource(new Error(message), blocked, message);
}
function settledRead(current: IntakeSnapshot, owner: IntakeOwner, session: IntakeSessionWire, conflicts: readonly IntakeConflict[]): IntakeSnapshot {
  if (session.intakeSessionId !== owner.sessionId) return failedRead(current, owner, new Error("Intake reload returned a different session"));
  try {
    const minimum = conflicts.reduce((version, conflict) => Math.max(version, conflictVersion(conflict, owner.sessionId)), 0);
    if (session.expectedVersion < minimum) return failedRead(current, owner, new Error(`Intake reload returned version ${session.expectedVersion}, below recorded version ${minimum}`));
  } catch (cause) {
    return failedRead(current, owner, new Error("Could not verify the recorded Intake version", { cause }));
  }
  const verified = retainedCheck(owner.commandView);
  const checked = current.checked === undefined ? verified : newestSession(current.checked, verified);
  return { owner, resource: reconcileRead(owner.commandView, session, checked, true) };
}
type ReadSettlement = {
  setSnapshot: SetSnapshot;
  problem: ReturnType<typeof useIntakeCommands>["problem"];
  setProblem: ReturnType<typeof useIntakeCommands>["setProblem"];
};

function acceptSettledRead(owner: IntakeOwner, session: IntakeSessionWire, { setSnapshot, problem, setProblem }: ReadSettlement): boolean {
  const conflicts = retainedConflicts(owner.commandView);
  const read = setSnapshot(current => settledRead(current, owner, session, conflicts));
  if (read.resource.state !== "loaded") return false;
  confirmConflicts(conflicts);
  if (problem?.kind === "conflict") {
    if (problem.applied || !conflicts.some(({ version }) => version !== undefined)) return false;
    setProblem(current => current === problem ? null : current);
  }
  return true;
}
function observeIntakeRead(owner: IntakeOwner, acceptRead: (owner: IntakeOwner, session: IntakeSessionWire) => void,
  setSnapshot: SetSnapshot, publishAfterRead: RefObject<(() => void) | undefined>): () => void {
  setSnapshot(current => ({ owner, resource: refreshing(current, owner),
    ...(current.owner?.commandView === owner.commandView && current.checked !== undefined ? { checked: current.checked } : {}) }));
  const stop = observeResource(() => owner.client.intakeSession(owner.sessionId),
    session => acceptRead(owner, session), cause => setSnapshot(current => failedRead(current, owner, cause)));
  return () => {
    publishAfterRead.current = undefined;
    stop();
  };
}
function correctionDraft(snapshot: IntakeSnapshot, view: IntakeCommandView, resource: IntakeResource, commandLocked: boolean) {
  const served = displayedSession(resource);
  const checked = snapshot.owner?.commandView === view && served === undefined && disagreementFor(view)?.held === undefined ? snapshot.checked : undefined;
  return { session: served ?? checked, draftOnly: checked !== undefined, canDraftCorrection: !commandLocked && checked !== undefined };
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
    if (!acceptSettledRead(owner, session, { setSnapshot, problem, setProblem })) return;
    publishAfterRead.current = publishConfirmation;
    publishConfirmation();
  });
  useEffect(() => {
    const dispose = observeIntakeRead(owner, (request, session) => acceptRead(request, session), setSnapshot, publishAfterRead);
    stopRead.current = dispose;
    return dispose;
  }, [owner, setSnapshot]);
  const commandLocked = commands.busy || problem?.kind === "conflict" || hasUnconfirmedConflict(commandView);
  const busy = commandLocked || resource.state !== "loaded" || resource.stale;
  const issue: typeof commands.issue = (session, command, pendingKey) => {
    if (!busy && resource.session === session) commands.issue(session, command, pendingKey);
  };
  return {
    ...intake,
    ...correctionDraft(snapshot, commandView, resource, commandLocked),
    issue,
    resource,
    reload,
    reloading: resource.state === "loaded" && resource.stale,
    busy,
  };
}
function useIntakeSnapshot() {
  const [snapshot, renderSnapshot] = useState<IntakeSnapshot>({ resource: { state: "loading" } });
  const latest = useRef(snapshot);
  const setSnapshot = useCallback((update: SnapshotUpdate) => {
    latest.current = update(latest.current);
    renderSnapshot(latest.current);
    return latest.current;
  }, []);
  return { snapshot, latest, setSnapshot };
}
function adoptRead(current: IntakeSnapshot, session: IntakeSessionWire, keepRead: boolean): IntakeSnapshot {
  if (keepRead) {
    const { resource } = current;
    if (current.owner === undefined || resource.state !== "loaded" || resource.stale) {
      return { ...current, checked: newestSession(session, current.checked) };
    }
    return { ...current, resource: reconcileRead(current.owner.commandView, resource.session, session, false) };
  }
  return { owner: current.owner, resource: { state: "loaded", session: newestSession(session, displayedSession(current.resource)), stale: false } };
}
