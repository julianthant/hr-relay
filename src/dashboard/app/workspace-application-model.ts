import { primaryKey, windowsKeyboard } from "../lib/keyboard.js";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { QuitCheck } from "../../models/dashboard/application-lifecycle.js";
import { UNREADABLE_SAVE_QUIT_EFFECT, unreadableSaveMessage } from "../../models/runtime/dashboard-control.js";
import { parseCommand } from "../../rules/commands/parse-command.js";
import type { useApplicationLifecycle } from "../state/application-lifecycle-model.js";
import { LOADING, observeAsyncResource, type AsyncResource } from "../state/async-resource.js";
import type { CommandExecutionScope, RetainedCommandAttempt } from "./commands/command-executor.js";
import { attemptUnresolved } from "./commands/command-outcome.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceCommands } from "./workspace-shell-command-model.js";


function changesApplication({ request, scope }: RetainedCommandAttempt, current: CommandExecutionScope): boolean {
  return scope.actorId === current.actorId && scope.authority === current.authority && scope.client === current.client
    && (request.family === "application" || "targets" in request && request.type === "resume");
}

function quitHeld(attempt: RetainedCommandAttempt): boolean {
  return attempt.request.type === "pause-all-and-quit" && (attemptUnresolved(attempt) || attempt.outcome?.kind === "confirmed");
}

function quitCheckOutcome(check: AsyncResource<QuitCheck> | undefined): { passed: boolean; problem?: string; effect?: string } {
  if (check?.state === "failed") return { passed: false, problem: "Could not check the saves" };
  if (check?.state !== "loaded") return { passed: false };
  return "unreadableWriteRunId" in check.value ? { passed: true, effect: UNREADABLE_SAVE_QUIT_EFFECT,
    problem: unreadableSaveMessage("quit", check.value.unreadableWriteRunId) } : { passed: true };
}

export function useWorkspaceApplication(lifecycle: ReturnType<typeof useApplicationLifecycle>, { executor, scope }: WorkspaceScope, execute: WorkspaceCommands["execute"], clock: WorkspaceDay["clock"]) {
  const [quitRequest, setQuitRequest] = useState<{ authority: object; check: AsyncResource<QuitCheck> }>();
  const cancelCheck = useRef<(() => void) | undefined>(undefined);
  const { authority } = scope;
  const check = quitRequest?.authority === authority ? quitRequest.check : undefined;
  const { readQuit } = lifecycle;
  const { problem: quitProblem, effect: quitEffect, passed } = quitCheckOutcome(check);
  const application = lifecycle.resource.state === "loaded" ? lifecycle.resource.value : undefined;
  const attempts = executor.retainedAttempts().filter(attempt => changesApplication(attempt, scope));
  const quitting = attempts.some(quitHeld) || application?.state === "quitting";
  const idle = !attempts.some(attemptUnresolved) && !quitting;
  const isIdle = useEffectEvent(() => idle);
  useEffect(() => {
    const requestQuit = (event: KeyboardEvent) => {
      if (event.defaultPrevented || windowsKeyboard() && event.shiftKey) return;
      if (primaryKey(event) && !event.altKey && event.key.toLowerCase() === "q") {
        event.preventDefault();
        if (!isIdle()) return;
        cancelCheck.current?.();
        setQuitRequest({ authority, check: LOADING });
        const controller = new AbortController();
        const stop = observeAsyncResource(() => readQuit(controller.signal), result => setQuitRequest({ authority, check: result }));
        cancelCheck.current = () => {
          stop();
          controller.abort();
        };
      }
    };
    window.addEventListener("keydown", requestQuit);
    return () => {
      window.removeEventListener("keydown", requestQuit);
      cancelCheck.current?.();
    };
  }, [authority, readQuit]);
  const dismissQuit = () => {
    cancelCheck.current?.();
    setQuitRequest(undefined);
  };
  const quittable = idle && passed && application?.state === "ready"
    && application.quitUnavailable !== true ? application : undefined;
  const quit = (): void => {
    if (quittable === undefined) return;
    const envelope = { commandId: crypto.randomUUID(), requestedAt: clock.now(), requestedBy: scope.actorId, source: "dashboard" };
    const targets = quittable.targets.map(({ runId, expectedVersion }) => ({ runId, expectedVersion }));
    void execute(parseCommand({ ...envelope, family: "application", type: "pause-all-and-quit",
      target: { runtimeGeneration: quittable.runtimeGeneration }, payload: { targets, confirmed: true } }), "Quit requested").then(lifecycle.refresh);
  };
  return { quitting, quitRequested: check !== undefined, quitProblem, quitEffect, canQuit: quittable !== undefined && quittable.pause !== "pause-pending", quit, dismissQuit,
    lifecycleFailed: lifecycle.resource.state === "failed", runsActive: (application?.targets.length ?? 0) > 0 };
}
