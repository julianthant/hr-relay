import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { usePersonPreferences } from "../lib/person-preferences.js";
import { useDashboardCommandExecutor, useDashboardReadOnlyReason } from "../state/client-context-model.js";
import type { PersonPreferencesOwner } from "../state/person-preferences-model.js";
import { settingsSaveFailure } from "../surfaces/settings/editor/settings-attempt-model.js";
import type { CommandExecutionScope, CommandExecutor, CommandOutcome, RetainedCommandRequest } from "./commands/command-executor.js";
import { commandAttemptView } from "./commands/command-outcome.js";
import { runStartRefusalToast, sampleRunRefusalToast } from "./commands/command-result.js";
import { appliedWorkerStartupToast } from "./commands/worker-startup-toast.js";
import type { DashboardAuthority, DashboardCommandBinding } from "./dashboard-app-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { ShowToast } from "./workspace-input.js";

type ScopeInput = Readonly<{
  authority: Readonly<Pick<DashboardAuthority, "epoch" | "catalog" | "profileTarget"> & DashboardAuthority["selection"]>;
  actorId: string;
  dayView: WorkspaceDay;
  toast: ShowToast;
}>;
export type WorkspaceScope = ReturnType<typeof useWorkspaceScope>;

function unlandedToast(request: RetainedCommandRequest | undefined, outcome: Exclude<CommandOutcome, { kind: "confirmed" }>): Parameters<ShowToast>[0] | undefined {
  if (request?.type === "apply-settings" || request?.type === "apply-protected-settings") return undefined;
  if (outcome.kind === "refused" && outcome.feedback.code === "SAMPLE_RUN_REFUSED") return sampleRunRefusalToast();
  if (request?.family === "start" && (outcome.kind === "refused" || outcome.kind === "conflict")) return runStartRefusalToast(outcome.feedback.text);
  return { tone: outcome.kind === "conflict" ? "warning" : "danger", title: outcome.feedback.text };
}

function useCommandFeedback(executor: CommandExecutor, toast: ShowToast): (outcome: CommandOutcome) => void {
  return useCallback((outcome: CommandOutcome): void => {
    if (commandAttemptView(outcome).view === "unknown") return;
    const request = executor.retainedAttempts().find(attempt => attempt.request.commandId === outcome.commandId)?.request;
    const notice = outcome.kind !== "confirmed" ? unlandedToast(request, outcome)
      : request === undefined ? undefined : appliedWorkerStartupToast(request, outcome.reply);
    if (notice !== undefined) toast(notice);
  }, [executor, toast]);
}

function useCurrentScope(scope: CommandExecutionScope) {
  const current = useRef<CommandExecutionScope | undefined>(scope);
  current.current = scope;
  useLayoutEffect(() => {
    current.current = scope;
    return () => { if (current.current === scope) current.current = undefined; };
  }, [scope]);
  return current;
}

export function useWorkspaceScope({ authority: { epoch, catalog, profileTarget, route, workflowId }, actorId, dayView, toast }: ScopeInput) {
  const { clock, today, day, state, inboxDay, inboxState } = dayView, { client } = epoch;
  const authority: DashboardAuthority = useMemo(() => Object.freeze({ epoch, profileTarget, catalog, now: clock.now, today, day, dayState: state,
    selection: Object.freeze({ route, workflowId }) }), [epoch, profileTarget, catalog, clock, today, day, state, route, workflowId]);
  const executor = useDashboardCommandExecutor();
  const readOnlyReason = useDashboardReadOnlyReason();
  const scope = useMemo(() => Object.freeze({ actorId, client, authority: epoch, dayRequest: state.request, readOnlyReason }), [actorId, client, epoch, state.request, readOnlyReason]);
  const currentScope = useCurrentScope(scope);
  const feedback = useCommandFeedback(executor, toast);
  const binding: DashboardCommandBinding = useMemo(() => Object.freeze({ authority, executor, scope, feedback }), [authority, executor, scope, feedback]);
  const inboxBinding = useMemo(() => inboxDay === undefined ? binding : Object.freeze({ ...binding,
    authority: Object.freeze({ ...authority, day: inboxDay, dayState: inboxState }) }), [inboxDay, binding, authority, inboxState]);
  return { epoch, client, executor, scope, currentScope, feedback, binding, inboxBinding };
}

export function usePreferenceConnection(preferences: PersonPreferencesOwner, { client, epoch, scope, binding }: WorkspaceScope, { state }: WorkspaceDay,
  { settingsOpen, toast }: { settingsOpen: boolean; toast: ShowToast }) {
  const currentBinding = useRef(binding);
  currentBinding.current = binding;
  useEffect(() => {
    const connected = currentBinding.current;
    return preferences.connect(client, { ...connected, scope, authority: { ...connected.authority, epoch } }, () => currentBinding.current);
  }, [preferences, client, epoch, scope]);
  useEffect(() => { preferences.streamChanged(); }, [preferences, state.rows, state.connection.state]);
  const { value, problem } = usePersonPreferences();
  const shownInSettings = useRef(settingsOpen);
  useEffect(() => { shownInSettings.current = settingsOpen; }, [settingsOpen]);
  useEffect(() => { if (problem && !shownInSettings.current) toast({ ...settingsSaveFailure(), title: problem }); }, [problem, toast]);
  return value;
}
