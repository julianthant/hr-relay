import { useEffect, useState } from "react";
import { parseCommand } from "../../rules/commands/parse-command.js";
import type { useApplicationLifecycle } from "../state/application-lifecycle-model.js";
import type { CommandExecutionScope, RetainedCommandAttempt } from "./commands/command-executor.js";
import { attemptUnresolved } from "./commands/command-outcome.js";
import type { WorkspaceScope } from "./workspace-command-scope-model.js";
import type { WorkspaceDay } from "./workspace-day-model.js";
import type { WorkspaceCommands } from "./workspace-shell-command-model.js";

type ApplicationInput = Readonly<{ lifecycle: ReturnType<typeof useApplicationLifecycle>; commandScope: WorkspaceScope; commands: WorkspaceCommands; dayView: WorkspaceDay }>;

function changesApplication({ request, scope }: RetainedCommandAttempt, current: CommandExecutionScope): boolean {
  return scope.actorId === current.actorId && scope.authority === current.authority && scope.client === current.client
    && (request.family === "application" || "targets" in request && request.type === "resume");
}

function quitHeld(attempt: RetainedCommandAttempt): boolean {
  return attempt.request.type === "pause-all-and-quit" && (attemptUnresolved(attempt) || attempt.outcome?.kind === "confirmed");
}

export function useWorkspaceApplication({ lifecycle, commandScope: { executor, scope }, commands: { execute }, dayView: { clock } }: ApplicationInput) {
  const [quitRequested, setQuitRequested] = useState(false);
  const application = lifecycle.resource.state === "loaded" ? lifecycle.resource.value : undefined;
  const attempts = executor.retainedAttempts().filter(attempt => changesApplication(attempt, scope));
  const quitting = attempts.some(quitHeld) || application?.state === "quitting";
  const idle = !attempts.some(attemptUnresolved) && !quitting;
  useEffect(() => {
    const requestQuit = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "q") {
        event.preventDefault();
        if (idle) setQuitRequested(true);
      }
    };
    window.addEventListener("keydown", requestQuit);
    return () => window.removeEventListener("keydown", requestQuit);
  }, [idle]);
  const quittable = idle && application?.state === "ready" && application.quitUnavailable !== true ? application : undefined;
  const quit = (): void => {
    if (quittable === undefined) return;
    const envelope = { commandId: crypto.randomUUID(), requestedAt: clock.now(), requestedBy: scope.actorId, source: "dashboard" };
    const targets = quittable.targets.map(({ runId, expectedVersion }) => ({ runId, expectedVersion }));
    void execute(parseCommand({ ...envelope, family: "application", type: "pause-all-and-quit",
      target: { runtimeGeneration: quittable.runtimeGeneration }, payload: { targets, confirmed: true } }), "Quit requested").then(lifecycle.refresh);
  };
  return { quitting, quitRequested, canQuit: quittable !== undefined && quittable.pause !== "pause-pending", quit, dismissQuit: () => setQuitRequested(false),
    lifecycleFailed: lifecycle.resource.state === "failed", runsActive: (application?.targets.length ?? 0) > 0 };
}
