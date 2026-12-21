import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from "react";
import type { IntakeSessionWire } from "../../models/intake/wire.js";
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
interface IntakeOwner { readonly client: DashboardClient; readonly sessionId: string; readonly commandView: IntakeCommandView; readonly generation: number }

type IntakeSnapshot = { owner?: IntakeOwner | undefined; resource: IntakeResource; checked?: IntakeSessionWire };
const confirmedConflicts = new WeakSet<CommandOutcome>();

function displayedSession(resource: IntakeResource): IntakeSessionWire | undefined {
  if (resource.state === "failed") return resource.retained;
  return resource.state === "loaded" ? resource.session : undefined;
}

function refreshing(snapshot: IntakeSnapshot, owner: IntakeOwner): IntakeResource {
  if (snapshot.owner?.client !== owner.client || snapshot.owner.sessionId !== owner.sessionId) return { state: "loading" };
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

function adoptedSession(current: IntakeSnapshot, session: IntakeSessionWire, keepRead: boolean): IntakeSnapshot {
  if (keepRead && (current.resource.state !== "loaded" || current.resource.stale)) return { ...current, checked: session };
  const displayed = displayedSession(current.resource);
  const next = keepRead && displayed !== undefined ? newestSession(displayed, session) : newestSession(session, displayed);
  return { owner: current.owner, resource: { state: "loaded", session: next, stale: false } };
}

function unresolvedConflicts({ client, sessionId, scope, executor }: IntakeCommandView) {
  if (scope?.client !== client || executor === undefined) return [];
  return executor.retainedAttempts().flatMap(({ request, outcome, scope: originalScope }) => {
    if (!("family" in request) || request.family !== "intake" || request.target.intakeSessionId !== sessionId) return [];
    if (outcome === undefined || confirmedConflicts.has(outcome) || !sameAuthority(scope, originalScope)) return [];
    const view = commandAttemptView(outcome);
    return view.view === "conflict" && view.currentVersion !== undefined ? [{ outcome, version: view.currentVersion }] : [];
  });
}

function reloadMismatch(session: IntakeSessionWire, owner: IntakeOwner, conflicts: readonly { version: number }[]): Error | undefined {
  if (session.intakeSessionId !== owner.sessionId) return new Error("Intake reload returned a different session");
  const minimum = conflicts.reduce((version, conflict) => Math.max(version, conflict.version), 0);
  if (session.expectedVersion < minimum) {
    return new Error(`Intake reload returned version ${session.expectedVersion}, below recorded version ${minimum}`);
  }
  return undefined;
}

function settleRead(
  owner: IntakeOwner,
  session: IntakeSessionWire,
  setSnapshot: (update: (current: IntakeSnapshot) => IntakeSnapshot) => void,
  clearConflict: () => void,
): boolean {
  const conflicts = unresolvedConflicts(owner.commandView);
  const mismatch = reloadMismatch(session, owner, conflicts);
  if (mismatch !== undefined) {
    setSnapshot(current => failedRead(current, owner, mismatch));
    return false;
  }
  setSnapshot(current => current.owner !== owner ? current : {
    owner, resource: { state: "loaded", session: newestSession(session, current.checked), stale: false },
  });
  if (conflicts.length > 0) {
    for (const { outcome } of conflicts) confirmedConflicts.add(outcome);
    clearConflict();
  }
  return true;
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
  const [snapshot, setSnapshot] = useState<IntakeSnapshot>({ resource: { state: "loading" } });
  const [generation, setGeneration] = useState(0);
  const stopRead = useRef<(() => void) | undefined>(undefined);
  const publishAfterRead = useRef<(() => void) | undefined>(undefined);
  const adopt = useCallback((session: IntakeSessionWire, command?: IntakeRequest, keepRead = false) => {
    if (!keepRead) stopRead.current?.();
    setSnapshot(current => adoptedSession(current, session, keepRead));
    if (keepRead) publishAfterRead.current?.();
    if (command !== undefined) onApplied(command);
  }, [onApplied]);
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
    if (request !== owner) return;
    const canPublish = problem?.kind !== "conflict" || unresolvedConflicts(commandView).length > 0;
    const accepted = settleRead(owner, session, setSnapshot, () => {
      setProblem(current => current === problem && current?.kind === "conflict" ? null : current);
    });
    if (!accepted || !canPublish) return;
    publishAfterRead.current = publishConfirmation;
    publishConfirmation();
  });

  useEffect(() => {
    const dispose = observeIntakeRead(owner, (request, session) => acceptRead(request, session), setSnapshot, publishAfterRead);
    stopRead.current = dispose;
    return dispose;
  }, [owner]);

  const busy = commands.busy || problem?.kind === "conflict" || resource.state !== "loaded" || resource.stale || unresolvedConflicts(commandView).length > 0;
  const issue: typeof commands.issue = (session, command, pendingKey) => {
    if (!busy && resource.session === session) commands.issue(session, command, pendingKey);
  };
  return { ...intake, issue, resource, session: displayedSession(resource), reload, reloading: resource.state === "loaded" && resource.stale, busy };
}
