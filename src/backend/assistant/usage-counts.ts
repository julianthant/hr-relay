import { z } from "zod";
import { ActivityAssistantUsageSchema, type ActivityAssistantUsage } from "../../models/dashboard/activity.js";
import { createActivityDatePartReader } from "../../rules/activity/activity-volume.js";
import { PACIFIC_TIME_ZONE } from "../../models/dashboard/search-calendar.js";
import type { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { dashboardReadSlice } from "../storage/sqlite/dashboard-read-slice.js";

type UsageRange = { from: string; to: string; generatedAt: string };

export function queryAssistantUsage(database: AuthorityDatabase, input: UsageRange): ActivityAssistantUsage {
  return database.withAuthorityReadSnapshot(() => {
    const usage = queryAssistantUsageChunks(database, input, false).next();
    if (!usage.done) throw new Error("assistant-usage-synchronous-fold-yielded");
    return usage.value;
  });
}

function countProposal(database: AuthorityDatabase, proposed: Set<string>, actionId: string | null) {
  if (actionId === null) throw new Error("assistant-usage-proposal-actionId-missing");
  if (proposed.has(actionId)) return false;
  proposed.add(actionId);
  const action = database.authority.assistantAuthorization.action(actionId);
  if (action !== undefined && action.binding.profileId !== database.getMeta().profileId) throw new Error("assistant-usage-action-profileId-mismatch");
  return action?.command.family !== "notification";
}

function* dailyBuckets(bounds: UsageRange, check: ReturnType<typeof dashboardReadSlice>) {
  const messages = new Map<string, { day: string; count: number }>();
  const actions = new Map<string, { day: string; proposed: number }>();
  for (let instant = Date.parse(bounds.from); instant <= Date.parse(bounds.to); instant += 86_400_000) {
    const day = new Date(instant).toISOString().slice(0, 10);
    messages.set(day, { day, count: 0 });
    actions.set(day, { day, proposed: 0 });
    yield* check();
  }
  return { messages, actions };
}

export function* queryAssistantUsageChunks(database: AuthorityDatabase, input: UsageRange, chunked: boolean): Generator<void, ActivityAssistantUsage, void> {
  const bounds = z.strictObject({ from: z.iso.date(), to: z.iso.date(), generatedAt: z.iso.datetime({ offset: true }) }).parse(input);
  if (bounds.from > bounds.to) throw new Error("assistant-usage-range-invalid");
  const check = dashboardReadSlice(chunked);
  const { messages, actions } = yield* dailyBuckets(bounds, check);
  const dayOf = createActivityDatePartReader(PACIFIC_TIME_ZONE);
  const proposed = new Set<string>();
  const generatedAt = new Date(bounds.generatedAt).toISOString();
  const limit = 32;
  let after: readonly [string, string] | undefined;
  for (;;) {
    const page = database.authority.assistantHistory.activityMetadata(generatedAt, chunked ? { limit, ...(after === undefined ? {} : { after }) } : undefined);
    for (const message of page) {
      yield* check();
      const day = dayOf(message.createdAt), bucket = messages.get(day);
      if (message.kind === "turn" && bucket !== undefined) bucket.count++;
      if (message.kind !== "proposal") continue;
      if (!countProposal(database, proposed, message.actionId)) continue;
      const actionDay = actions.get(day);
      if (actionDay !== undefined) actionDay.proposed++;
    }
    const last = page.at(-1);
    if (!chunked || last === undefined || page.length < limit) break;
    after = [last.createdAt, last.id];
    yield* check();
  }
  if (chunked) yield;
  return ActivityAssistantUsageSchema.parse({
    assistantMessages: { state: "retained-history", days: [...messages.values()] },
    assistantTools: { state: "unavailable", reason: "not-recorded" },
    assistantActions: { state: "retained-history", days: [...actions.values()], approved: { state: "unavailable", reason: "not-recorded" } },
  });
}
