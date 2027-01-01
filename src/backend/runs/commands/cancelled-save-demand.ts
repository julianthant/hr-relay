import type { RunRecord } from "../../../models/run/record.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import { answerActivityId, cancelledSave, pendingCancelledAnswer } from "../../storage/sqlite/cancelled-save.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { cancelledAnswerAudit } from "./command-kernel.js";

function homeWorkflow(authority: AuthorityRepositories, run: RunRecord): string {
  const visited = new Set<string>();
  for (let child = run; ; ) {
    const { runId, parent, workflow } = child.envelope;
    if (visited.size >= 16 || visited.has(runId)) throw new Error("delegation-ancestry-cycle-or-depth");
    if (parent === undefined) return workflow;
    visited.add(runId);
    authority.dependencies.lifecycleEdgeForChild(parent.runId, runId);
    const owner = authority.runs.get(parent.runId);
    if (owner === undefined) throw new Error("delegation-parent-unavailable");
    child = owner;
  }
}

function unreadCancelledAnswer(authority: AuthorityRepositories, run: RunRecord, intent: WriteIntentRecord, now: string) {
  if (cancelledSave(authority, run) === undefined) return;
  const pending = pendingCancelledAnswer({ repositories: authority, auditFor: cancelledAnswerAudit }, run, intent, now);
  if (pending === undefined || authority.timelineEvents.get(answerActivityId(pending.command.commandId)) !== undefined) return;
  const home = homeWorkflow(authority, run);
  return authenticateDescendantHome(authority, run, home) ? home : undefined;
}

export function cancelledAnswerHome(authority: AuthorityRepositories, run: RunRecord, now: string): string | undefined {
  const saved = cancelledSave(authority, run);
  return saved === undefined ? undefined : unreadCancelledAnswer(authority, run, saved.intent, now);
}

export function cancelledAnswerWorkflows(authority: AuthorityRepositories, now: string): readonly string[] {
  const workflows = new Set<string>();
  for (const intent of authority.writeIntents.listUnresolved()) {
    if (intent.status !== "parked") continue;
    const run = authority.runs.get(intent.runId);
    if (run === undefined) continue;
    const home = unreadCancelledAnswer(authority, run, intent, now);
    if (home !== undefined) workflows.add(home);
  }
  return [...workflows].sort();
}
