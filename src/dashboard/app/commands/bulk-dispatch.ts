import type { BulkRunCommandOutcome, BulkRunCommandResponse } from "../../../rules/commands/commands.js";

export type BulkVerb = "cancel" | "retry" | "resume";

export interface BulkTarget {
  readonly runId: string;
  readonly title: string;
  readonly expectedVersion: number;
}

export interface BulkVerbPlan {
  readonly verb: BulkVerb;
  readonly label: string;
  readonly eligible: readonly BulkTarget[];
  readonly skipped: readonly { readonly runId: string; readonly title: string }[];
  readonly skippedReason?: string;
  readonly unavailable: readonly string[];
}

export const BULK_VERB_LABEL: Record<BulkVerb, string> = { cancel: "Cancel", retry: "Retry", resume: "Resume" };

export interface BulkBatchOutcome {
  readonly commandId: string;
  readonly plan: BulkVerbPlan;
  readonly subjects: ReadonlyMap<string, string>;
  readonly response: BulkRunCommandResponse;
  readonly days?: ReadonlyMap<string, string>;
}

export const BULK_RESULT_OUTCOMES = ["applied", "conflict", "refused", "errored"] as const;

export type BulkResultCounts = Readonly<Record<BulkRunCommandOutcome["outcome"], number>>;

export function bulkResultCounts(response: Extract<BulkRunCommandResponse, { state: "vector" }>): BulkResultCounts {
  const counts: Record<BulkRunCommandOutcome["outcome"], number> = {
    applied: 0,
    conflict: 0,
    refused: 0,
    errored: 0,
  };
  for (const result of response.results) counts[result.outcome] += 1;
  return counts;
}

export function bulkClosingAssurance(response: Extract<BulkRunCommandResponse, { state: "vector" }>): "clean" | "needs-review" {
  return response.results.every((result) => result.outcome === "applied")
    && response.results.length === response.requestedCount
    ? "clean"
    : "needs-review";
}


export function bulkUnavailableSentence(count: number, tense: "present" | "past"): string {
  const subject = `${String(count)} selected ${count === 1 ? "row" : "rows"}`;
  const object = count === 1 ? "it" : "them";
  if (tense === "past") {
    return `${subject} ${count === 1 ? "was" : "were"} no longer on this day when this batch was sent, `
      + `so nothing was sent for ${object}`;
  }
  return `${subject} ${count === 1 ? "is" : "are"} no longer on this day, `
    + `so nothing can be sent for ${object} from this screen`;
}
