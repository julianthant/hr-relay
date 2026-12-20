import { AssistantActivityWireSchema, type AssistantActivityWire, type AssistantDataTarget } from "../../models/dashboard/assistant.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../models/dashboard/projection.js";
import { createActivityDatePartReader } from "../../rules/activity/activity-volume.js";
import { PACIFIC_TIME_ZONE, searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import type { AssistantActionRecord } from "../../models/profiles/assistant-authorization.js";
import type { RunRecord } from "../../models/run/record.js";
import { COMMAND_ASSISTANT_METADATA, CommandActionSchema } from "../../rules/commands/commands.js";
import { LocalDateSchema } from "../../rules/identity/ids.js";
import type { Clock } from "../../rules/time/clock.js";
import type { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { readConfinedRun } from "../storage/sqlite/authority-errors.js";
import { z } from "zod";

const ActivityActionSchema = z.enum([...CommandActionSchema.options, "request", "proposal", "rerun", "edit-settings", "edit-notifications", "edit-spreadsheets", "chain"]);
const ActivityStatusSchema = z.enum(["applied", "approved", "declined", "proposed", "refused", "reviewed", "started", "unknown"]);
const ActivityCountSchema = z.strictObject({ action: ActivityActionSchema, status: ActivityStatusSchema, count: z.number().int().positive() });
export const AssistantActivityCountsSchema = z.array(ActivityCountSchema).max(ActivityActionSchema.options.length * ActivityStatusSchema.options.length);
type ActivityRow = AssistantActivityWire["rows"][number] & Omit<z.infer<typeof ActivityCountSchema>, "count">;
const statusLabel = { approved: "Approved", declined: "Declined", proposed: "Proposed", refused: "Refused", reviewed: "Reviewed", unknown: "Outcome unknown" } as const;
const runVerbs = { pause: "Pause", resume: "Resume", cancel: "Cancel", rerun: "Rerun", "recheck-write": "Verify the saved write for" } as const;

function readableRun(runs: Pick<AuthorityDatabase["authority"]["runs"], "get">, runId: string): RunRecord | undefined {
  return readConfinedRun<RunRecord | undefined>({ runId, read: () => runs.get(runId), keyed: () => runs.get(runId), identity: () => undefined });
}

function runTarget(run: RunRecord): AssistantDataTarget {
  return { kind: "run", runId: run.envelope.runId, day: LocalDateSchema.parse(searchPartitionDay(new Date(run.envelope.enqueuedAt))), section: "logs" };
}

type ActivityOptions = Readonly<{
  database: Pick<AuthorityDatabase, "authority" | "withAuthorityReadSnapshot" | "getMeta">;
  clock: Clock;
  assertCurrent(): void;
  workflowLabel(workflowId: string): string | undefined;
}>;
function activityLabels(options: ActivityOptions) {
  const workflowLabel = (id: string) => options.workflowLabel(id) ?? UNAVAILABLE_WORKFLOW_LABEL;
  const runLabel = (action: keyof typeof runVerbs, run: RunRecord | undefined) => run === undefined
    ? action === "rerun" ? "Rerun a run" : COMMAND_ASSISTANT_METADATA[action]
    : `${runVerbs[action]} ${workflowLabel(run.envelope.workflow)}`;
  const actionLabel = (action: AssistantActionRecord, run: RunRecord | undefined) => {
    const command = action.command;
    if (command.family === "start") return `Start ${workflowLabel(command.target.workflowId)}`;
    if (command.family === "run" && (command.type === "pause" || command.type === "resume" || command.type === "cancel")) {
      return runLabel(command.type, run);
    }
    return COMMAND_ASSISTANT_METADATA[command.type];
  };
  return { workflowLabel, runLabel, actionLabel };
}

type ActivityContext = ReturnType<typeof activityLabels> & {
  options: ActivityOptions;
  authority: ActivityOptions["database"]["authority"];
  dayOf: ReturnType<typeof createActivityDatePartReader>;
  day: string;
  now: string;
  since: string;
};

function actionStatus(state: AssistantActionRecord["state"], proposed: boolean, applied: boolean) {
  if (proposed) return "proposed";
  if (state === "cancelled") return "declined";
  if (state === "unknown") return "unknown";
  if (state === "settled") return applied ? "approved" : "refused";
  return "reviewed";
}

function actionRow(ctx: ActivityContext, action: AssistantActionRecord, proposed: boolean, message: { id: string; at: string }): ActivityRow[] {
  const { options, actionLabel, authority: { runs } } = ctx;
  if (action.binding.profileId !== options.database.getMeta().profileId) throw new Error("assistant-activity-action-profileId-mismatch");
  const { command, result } = action;
  const applied = result?.state === "applied" || result?.state === "already-applied";
  const affectedRuns = !proposed && applied ? result.affectedTargets.filter(target => target.family === "run") : [];
  const runId = command.family === "run" ? command.target.runId : affectedRuns.length === 1 ? affectedRuns[0]?.runId : undefined;
  const run = runId === undefined ? undefined : readableRun(runs, runId);
  const status = actionStatus(action.state, proposed, applied);
  return [{ ...message, label: `${statusLabel[status]}: ${actionLabel(action, run)}`, action: command.type, status,
    ...(run === undefined ? {} : { target: runTarget(run) }) }];
}

function historyRows(ctx: ActivityContext) {
  const { dayOf, day, now, authority: { assistantHistory, assistantAuthorization } } = ctx;
  return assistantHistory.activityMetadata(now).flatMap<ActivityRow>(message => {
    const at = message.kind === "turn" ? message.updatedAt : message.createdAt;
    if (dayOf(at) !== day) return [];
    if (message.kind === "turn" && message.delivery === "refused") return [{ id: message.id, at, label: "Request refused", action: "request", status: "refused" }];
    if (message.kind === "proposal" || message.kind === "decision") {
      if (message.actionId === null) throw new Error("assistant-activity-message-actionId-missing");
      const action = assistantAuthorization.action(message.actionId);
      const proposed = message.kind === "proposal";
      if (action !== undefined) return actionRow(ctx, action, proposed, { id: message.id, at });
      return [{ id: message.id, at, label: proposed ? "Proposed change" : "Reviewed proposal", action: "proposal", status: proposed ? "proposed" : "reviewed" }];
    }
    return [];
  });
}

function appendProposals(ctx: ActivityContext, rows: ActivityRow[]) {
  const { dayOf, day, now, since, workflowLabel, runLabel, authority: { assistantProposals, runs } } = ctx;
  for (const { snapshot, rows: results, answeredAt } of assistantProposals.forActivity(since, now)) {
    for (const { id, operation } of snapshot.rows) {
      const action = operation.kind === "workflow-start" ? "start-run" : operation.kind === "rerun" ? "rerun" : operation.action;
      const source = operation.kind === "workflow-start" ? undefined : readableRun(runs, operation.runId);
      const label = (run: RunRecord | undefined) => {
        const caption = operation.kind === "workflow-start" ? `Start ${workflowLabel(operation.workflowId)}`
          : runLabel(operation.kind === "rerun" ? "rerun" : operation.action, run);
        const dryRun = snapshot.chainSteps?.find(step => step.rowIds.includes(id))?.dryRun ?? snapshot.dryRun;
        return dryRun && operation.kind !== "run-action" ? `${caption} (dry run)` : caption;
      };
      if (id === snapshot.rows[0]?.id && dayOf(snapshot.createdAt) === day) rows.push({ id: snapshot.renderedMessageId, label: `Proposed: ${label(source)}`,
        at: snapshot.createdAt, action, status: "proposed", ...(source === undefined ? {} : { target: runTarget(source) }) });
      if (answeredAt === null || dayOf(answeredAt) !== day) continue;
      appendDecision(ctx, rows, { id, results, answeredAt, operation, label, source, action });
    }
  }
}

type ProposalActivity = ReturnType<ActivityContext["authority"]["assistantProposals"]["forActivity"]>[number];
function appendDecision(ctx: ActivityContext, rows: ActivityRow[], decision: {
  id: string; results: ProposalActivity["rows"]; answeredAt: string; operation: ProposalActivity["snapshot"]["rows"][number]["operation"];
  label: (run: RunRecord | undefined) => string; source: RunRecord | undefined; action: ActivityRow["action"];
}) {
  const { id, results, answeredAt, operation, label, source, action } = decision;
  const { runs } = ctx.authority;
  const result = results.find(row => row.rowId === id)?.result;
  if (result === undefined) throw new Error("assistant-activity-proposal-result-missing");
  const status = result.state === "applied" ? "approved" : result.state === "refused" ? "refused" : result.state === "unknown" ? "unknown" : "reviewed";
  const [runId] = result.state === "applied" && result.runIds.length === 1 ? result.runIds : [];
  const run = runId === undefined ? undefined : readableRun(runs, runId);
  const target = operation.kind === "run-action" ? source : run ?? source;
  rows.push({ id, label: `${statusLabel[status]}: ${label(source ?? run)}`, at: answeredAt, action, status,
    ...(target === undefined ? {} : { target: runTarget(target) }) });
}

function appendNotifications(ctx: ActivityContext, rows: ActivityRow[]) {
  const { dayOf, day, authority: { assistantAuthorization } } = ctx;
  for (const activity of assistantAuthorization.notificationActivity()) {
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
    const status = activity.outcome === "applied" || activity.outcome === "already-applied" ? "applied" : "refused";
    rows.push({ id: activity.id, label: status === "applied" ? applied : `Refused: ${requested}`, at: activity.completedAt, action: activity.operation, status });
  }
}

function appendSessions(ctx: ActivityContext, rows: ActivityRow[]) {
  const { dayOf, day, now, workflowLabel, authority: { assistantProposals, runs } } = ctx;
  for (const { claim, outcome } of assistantProposals.sessions.startedForActivity(day, now)) {
    if (outcome.state !== "started") continue;
    const workflowId = claim.command.target.workflowId;
    const label = `Started ${workflowLabel(workflowId)}${claim.dryRun ? " dry run" : ""}`;
    for (const runId of outcome.runIds) {
      const run = readableRun(runs, runId);
      if (run !== undefined && run.envelope.workflow !== workflowId) throw new Error("assistant-activity-session-workflow-mismatch");
      const at = run?.envelope.enqueuedAt ?? claim.claimedAt;
      if (dayOf(at) === day) rows.push({ id: runId, label, at, action: "start-run", status: "started", ...(run === undefined ? {} : { target: runTarget(run) }) });
    }
  }
}

function appendEdits(ctx: ActivityContext, rows: ActivityRow[], audience: "dashboard" | "model") {
  const { since, dayOf, day, authority: { assistantAppliedEdits, workbooks } } = ctx;
  const edits = assistantAppliedEdits.list(since).filter(edit => dayOf(edit.committedAt) === day);
  const workbookNames = new Map(edits.some(edit => edit.details.kind === "spreadsheets")
    ? workbooks.catalog().filter(entry => !entry.state.removed && entry.state.origin.kind !== "unavailable")
      .map(entry => [entry.libraryId, entry.name] as const)
    : []);
  for (const edit of edits) {
    const { details } = edit;
    const label = audience === "dashboard" ? edit.label.slice(0, 160)
      : { settings: "Changed a setting", notifications: "Changed a notification", spreadsheets: "Changed a spreadsheet" }[details.kind];
    rows.push({ id: edit.id, label, at: edit.committedAt, action: `edit-${details.kind}`, status: "applied",
      ...(details.kind === "spreadsheets" && workbookNames.has(details.libraryId)
        ? { target: { kind: "workbook" as const, libraryId: details.libraryId } } : {}) });
  }
  return workbookNames;
}

export function createAssistantActivityQuery(options: ActivityOptions) {
  const dayOf = createActivityDatePartReader(PACIFIC_TIME_ZONE);
  const labels = activityLabels(options);
  const readFor = (search: string, audience: "dashboard" | "model") => {
    const needle = z.string().max(200).parse(search).trim().toLowerCase();
    options.assertCurrent();
    const now = options.clock.now().toISOString(), day = dayOf(now);
    const result = options.database.withAuthorityReadSnapshot(() => {
      const since = `${day}T00:00:00.000Z`;
      const ctx = { options, authority: options.database.authority, dayOf, day, now, since, ...labels };
      const rows = historyRows(ctx);
      const chainStatus = {
        running: ["Chain in progress", "started"], "waiting-for-yes": ["Chain waiting for yes", "proposed"],
        stopped: ["Chain stopped", "declined"], failed: ["Chain failed", "refused"], done: ["Chain completed", "applied"],
      } as const;
      for (const chain of options.database.authority.assistantChains.activity(since, now)) {
        if (dayOf(chain.updated_at) !== day) continue;
        const [label, status] = chainStatus[chain.state];
        rows.push({ id: chain.id, label, status, action: "chain", at: chain.updated_at });
      }
      appendProposals(ctx, rows);
      appendNotifications(ctx, rows);
      appendSessions(ctx, rows);
      const workbookNames = appendEdits(ctx, rows, audience);
      const filtered = rows.filter(row => row.label.toLowerCase().includes(needle))
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
      return { day, rows: filtered, workbookNames };
    });
    options.assertCurrent();
    return result;
  };
  return {
    read: (search = ""): AssistantActivityWire => {
      const { day, rows } = readFor(search, "dashboard");
      return AssistantActivityWireSchema.parse({ day, rows: rows.map(({ action: _action, status: _status, ...row }) => row) });
    },
    readForModel: () => readFor("", "model"),
  };
}
