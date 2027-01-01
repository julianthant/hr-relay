import { toastSentence } from "../ds/primitives/toast-model.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { usePersonPreferences } from "../lib/person-preferences.js";
import { useDashboardCommandExecutor, useDashboardReadOnlyReason } from "../state/client-context-model.js";
import type { PersonPreferencesOwner } from "../state/person-preferences-model.js";
import type { CommandExecutionScope, CommandExecutor, CommandOutcome, RetainedCommandRequest } from "./commands/command-executor.js";
import { commandAttemptView } from "./commands/command-outcome.js";
import { retryLaunchReason, sampleRunRefusalToast } from "./commands/command-result.js";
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
  if (request?.family === "start") return undefined;
  if (outcome.kind === "refused" && outcome.feedback.code === "SAMPLE_RUN_REFUSED") return sampleRunRefusalToast();
  if (outcome.kind === "conflict") return { tone: "warning", title: "A newer change conflicts with this" };
  const fallback = outcome.kind === "failed" ? "Could not send this action" : "Relay refused this action";
  return { tone: "danger", title: outcome.feedback.code === "COMMAND_REFUSED" ? fallback : toastSentence(outcome.feedback.text, fallback) };
}

function useCommandFeedback(executor: CommandExecutor, toast: ShowToast, epoch: DashboardAuthority["epoch"]): (outcome: CommandOutcome) => void {
  return useCallback((outcome: CommandOutcome): void => {
    if (commandAttemptView(outcome).view === "unknown") return;
    const request = executor.retainedAttempts().find(attempt => attempt.request.commandId === outcome.commandId)?.request;
    if (request?.type === "retry" && outcome.kind === "refused") {
      const reason = retryLaunchReason(outcome.reply, epoch.bootstrap.workflows);
      if (reason !== undefined) {
        toast({ tone: "danger", title: reason });
        return;
      }
    }
    const notice = outcome.kind !== "confirmed" ? unlandedToast(request, outcome)
      : request === undefined ? undefined : appliedWorkerStartupToast(request, outcome.reply);
    if (notice !== undefined) toast(notice);
  }, [executor, toast, epoch]);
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
  const [, refreshRecovery] = useReducer((revision: number) => revision + 1, 0);
  const readOnlyReason = useDashboardReadOnlyReason();
  const scope = useMemo(() => Object.freeze({ actorId, client, authority: epoch, dayRequest: state.request, readOnlyReason,
    settingsOwner: profileTarget && Object.freeze({ ...profileTarget, descriptorHash: epoch.bootstrap.descriptorHash }) }),
  [actorId, client, epoch, state.request, readOnlyReason, profileTarget]);
  const currentScope = useCurrentScope(scope);
  const feedback = useCommandFeedback(executor, toast, epoch);
  const binding: DashboardCommandBinding = useMemo(() => Object.freeze({ authority, executor, scope, feedback, refreshRecovery }), [authority, executor, scope, feedback]);
  const inboxBinding = useMemo(() => inboxDay === undefined ? binding : Object.freeze({ ...binding,
    authority: Object.freeze({ ...authority, day: inboxDay, dayState: inboxState }) }), [inboxDay, binding, authority, inboxState]);
  return { epoch, client, executor, scope, currentScope, feedback, refreshRecovery, binding, inboxBinding };
}

export function usePreferenceConnection(preferences: PersonPreferencesOwner, { client, epoch, scope, binding }: WorkspaceScope, { state }: WorkspaceDay, toast: ShowToast) {
  const currentBinding = useRef(binding), currentToast = useRef(toast);
  currentBinding.current = binding;
  currentToast.current = toast;
  useEffect(() => {
    const connected = currentBinding.current;
    return preferences.connect(client, { ...connected, scope, authority: { ...connected.authority, epoch } }, () => currentBinding.current,
      () => currentToast.current({ tone: "warning", title: "Preference changed before your edit was saved" }));
  }, [preferences, client, epoch, scope]);
  useEffect(() => { preferences.streamChanged(); }, [preferences, state.rows, state.connection.state]);
  return usePersonPreferences().value;
}
