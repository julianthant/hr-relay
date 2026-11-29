import { AssistantActivityWireSchema, type AssistantActivityWire, type AssistantDataTarget } from "../../models/dashboard/assistant.js";
import { createActivityDatePartReader } from "../../models/dashboard/activity-volume.js";
import { PACIFIC_TIME_ZONE, searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import type { AssistantActionRecord } from "../../models/profiles/assistant-authorization.js";
import type { RunRecord } from "../../models/run/record.js";
import { COMMAND_ASSISTANT_METADATA } from "../../rules/commands/commands.js";
import { LocalDateSchema } from "../../rules/identity/ids.js";
import type { Clock } from "../../rules/time/clock.js";
import type { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { z } from "zod";

function runTarget(run: RunRecord): AssistantDataTarget {
  return { kind: "run", runId: run.envelope.runId, day: LocalDateSchema.parse(searchPartitionDay(new Date(run.envelope.enqueuedAt))), section: "logs" };
}

export function createAssistantActivityQuery(options: Readonly<{
  database: Pick<AuthorityDatabase, "authority" | "withAuthorityReadSnapshot" | "getMeta">;
  clock: Clock;
  assertCurrent(): void;
  workflowLabel(workflowId: string): string;
}>) {
  const dayOf = createActivityDatePartReader(PACIFIC_TIME_ZONE);
  const actionLabel = (action: AssistantActionRecord, run: RunRecord | undefined) => {
    const command = action.command;
    if (command.family === "start") return `Start ${options.workflowLabel(command.target.workflowId)}`;
    if (run !== undefined && command.family === "run" && (command.type === "pause" || command.type === "resume" || command.type === "cancel")) {
      return `${{ pause: "Pause", resume: "Resume", cancel: "Cancel" }[command.type]} ${options.workflowLabel(run.envelope.workflow)}`;
    }
    return COMMAND_ASSISTANT_METADATA[command.type];
  };
  const readFor = (search: string, audience: "dashboard" | "model"): AssistantActivityWire => {
    const needle = z.string().max(200).parse(search).trim().toLowerCase();
    options.assertCurrent();
    const now = options.clock.now().toISOString(), day = dayOf(now);
    const result = options.database.withAuthorityReadSnapshot(() => {
      const rows = options.database.authority.assistantHistory.activityMetadata(now).flatMap<AssistantActivityWire["rows"][number]>(message => {
        const at = message.kind === "turn" ? message.updatedAt : message.createdAt;
        if (dayOf(at) !== day) return [];
        let label = message.kind === "turn" && message.delivery === "refused" ? "Request refused"
          : message.kind === "proposal" ? "Proposed change" : message.kind === "decision" ? "Reviewed proposal" : undefined;
        if (message.kind === "proposal" || message.kind === "decision") {
          if (message.actionId === null) throw new Error("assistant-activity-message-actionId-missing");
          const action = options.database.authority.assistantAuthorization.action(message.actionId);
          if (action !== undefined) {
            if (action.binding.profileId !== options.database.getMeta().profileId) throw new Error("assistant-activity-action-profileId-mismatch");
            const { command, result } = action;
            const runId = command.family === "run" ? command.target.runId
              : message.kind === "decision" && (result?.state === "applied" || result?.state === "already-applied") && result.affectedTargets.length === 1
                && result.affectedTargets[0]?.family === "run" ? result.affectedTargets[0].runId : undefined;
            const run = runId === undefined ? undefined : options.database.authority.runs.get(runId);
            const verb = message.kind === "proposal" ? "Proposed" : action.state === "cancelled" ? "Declined"
              : action.state === "unknown" ? "Outcome unknown" : action.state === "settled"
                ? action.result?.state === "applied" || action.result?.state === "already-applied" ? "Approved" : "Refused" : "Reviewed";
            label = `${verb}: ${actionLabel(action, run)}`;
            if (run !== undefined) return [{ id: message.id, label, at, target: runTarget(run) }];
          }
        }
        return label === undefined ? [] : [{ id: message.id, label, at }];
      });
      for (const activity of options.database.authority.assistantAuthorization.notificationActivity()) {
        if (dayOf(activity.completedAt) !== day) continue;
        const noun = activity.operation.endsWith("-all") ? "notifications" : "notification";
        const labels = {
          "notification-read": [`Marked ${noun} read`, `Mark ${noun} read`],
          "notification-read-all": [`Marked ${noun} read`, `Mark ${noun} read`],
          "notification-unread": [`Marked ${noun} unread`, `Mark ${noun} unread`],
          "notification-unread-all": [`Marked ${noun} unread`, `Mark ${noun} unread`],
          "notification-snooze": [`Snoozed ${noun}`, `Snooze ${noun}`],
          "notification-snooze-all": [`Snoozed ${noun}`, `Snooze ${noun}`],
          "notification-unsnooze": [`Unsnoozed ${noun}`, `Unsnooze ${noun}`],
          "notification-unsnooze-all": [`Unsnoozed ${noun}`, `Unsnooze ${noun}`],
          "notification-clear": [`Cleared ${noun}`, `Clear ${noun}`],
        } as const;
        const [applied, requested] = labels[activity.operation];
        const label = activity.outcome === "applied" || activity.outcome === "already-applied" ? applied : `Refused: ${requested}`;
        rows.push({ id: activity.id, label, at: activity.completedAt });
      }
      const since = `${day}T00:00:00.000Z`;
      for (const { claim, outcome } of options.database.authority.assistantProposals.sessions.startedForActivity(day, now)) {
        if (outcome.state !== "started") continue;
        const workflowId = claim.command.target.workflowId;
        const label = `Started ${options.workflowLabel(workflowId)}${claim.dryRun ? " dry run" : ""}`;
        for (const runId of outcome.runIds) {
          const run = options.database.authority.runs.get(runId);
          if (run !== undefined && run.envelope.workflow !== workflowId) throw new Error("assistant-activity-session-workflow-mismatch");
          const at = run?.envelope.enqueuedAt ?? claim.claimedAt;
          if (dayOf(at) === day) rows.push({ id: runId, label, at, ...(run === undefined ? {} : { target: runTarget(run) }) });
        }
      }
      for (const edit of options.database.authority.assistantAppliedEdits.list(since)) {
        if (dayOf(edit.committedAt) !== day) continue;
        const label = audience === "dashboard" ? edit.label.slice(0, 160)
          : { settings: "Changed a setting", notifications: "Changed a notification", spreadsheets: "Changed a spreadsheet" }[edit.details.kind];
        rows.push({ id: edit.id, label, at: edit.committedAt });
      }
      const filtered = rows.filter(row => row.label.toLowerCase().includes(needle))
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
      return AssistantActivityWireSchema.parse({ day, rows: filtered });
    });
    options.assertCurrent();
    return result;
  };
  return {
    read: (search = "") => readFor(search, "dashboard"),
    readForModel: () => readFor("", "model"),
  };
}
