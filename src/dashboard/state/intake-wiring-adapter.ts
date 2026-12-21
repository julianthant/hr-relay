import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IntakeSessionWire } from "../../models/intake/wire.js";
import type { DashboardClient } from "../client/index.js";
import { intakeFailureMessage, useIntakeCommands, type IntakeRequest } from "../surfaces/intake/intake-command-model.js";
import { observeResource } from "./async-resource.js";

export type IntakeResource =
  | { readonly state: "loading" }
  | { readonly state: "loaded"; readonly session: IntakeSessionWire; readonly stale: boolean }
  | { readonly state: "failed"; readonly message: string; readonly cause: unknown; readonly retained?: IntakeSessionWire };
interface IntakeOwner { readonly client: DashboardClient; readonly sessionId: string; readonly commandView: object; readonly generation: number }

type IntakeSnapshot = { owner?: IntakeOwner; resource: IntakeResource };

function displayedSession(resource: IntakeResource): IntakeSessionWire | undefined {
  if (resource.state === "failed") return resource.retained;
  return resource.state === "loaded" ? resource.session : undefined;
}

function refreshing(snapshot: IntakeSnapshot, owner: IntakeOwner): IntakeResource {
  if (snapshot.owner?.client !== owner.client || snapshot.owner.sessionId !== owner.sessionId) return { state: "loading" };
  const session = displayedSession(snapshot.resource);
  return session === undefined ? { state: "loading" } : { state: "loaded", session, stale: true };
}

export function useIntakeWiringAdapter(client: DashboardClient, sessionId: string, onApplied: (command: IntakeRequest) => void) {
  const [snapshot, setSnapshot] = useState<IntakeSnapshot>({ resource: { state: "loading" } });
  const [generation, setGeneration] = useState(0);
  const stopRead = useRef<(() => void) | undefined>(undefined);
  const adopt = useCallback((session: IntakeSessionWire, command?: IntakeRequest) => {
    stopRead.current?.();
    setSnapshot(current => {
      const displayed = displayedSession(current.resource);
      const next = displayed !== undefined && displayed.expectedVersion > session.expectedVersion ? displayed : session;
      return { ...current, resource: { state: "loaded", session: next, stale: false } };
    });
    if (command !== undefined) onApplied(command);
  }, [onApplied]);
  const refresh = useCallback(() => {
    stopRead.current?.();
    setGeneration(value => value + 1);
  }, []);
  const commands = useIntakeCommands(client, sessionId, adopt, refresh);
  const { publishConfirmation, setProblem, ...intake } = commands;
  const reload = useCallback(() => {
    setProblem(problem => problem?.kind === "conflict" ? null : problem);
    refresh();
  }, [refresh, setProblem]);
  const owner = useMemo(() => ({ client, sessionId, commandView: commands.commandView, generation }), [client, sessionId, commands.commandView, generation]);
  const resource = snapshot.owner === owner ? snapshot.resource : refreshing(snapshot, owner);

  useEffect(() => {
    setSnapshot(current => ({ owner, resource: refreshing(current, owner) }));
    const stop = observeResource(() => client.intakeSession(sessionId),
      session => setSnapshot({ owner, resource: { state: "loaded", session, stale: false } }),
      cause => setSnapshot(current => ({ owner, resource: { state: "failed", message: intakeFailureMessage(), cause,
        ...(current.resource.state === "loaded" ? { retained: current.resource.session } : {}) } })));
    stopRead.current = stop;
    return stop;
  }, [client, sessionId, owner]);

  const busy = commands.busy || commands.problem?.kind === "conflict" || resource.state !== "loaded" || resource.stale;
  useEffect(() => {
    if (!busy) publishConfirmation();
  }, [busy, publishConfirmation]);
  const dispatch = commands.issue;
  const issue: typeof commands.issue = (session, command, pendingKey) => {
    if (!busy && resource.session === session) dispatch(session, command, pendingKey);
  };
  const reloading = resource.state === "loaded" && resource.stale;
  return { ...intake, setProblem, issue, resource, session: displayedSession(resource), reload, reloading, busy };
}
