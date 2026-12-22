import type { z } from "zod";
import type { ServedHeaderCandidateSchema } from "../../../rules/intake/header-discovery.js";
import type { DetectedColumnSchema } from "../../../models/intake/mapping.js";
import type { SuggestionSchema } from "../../../models/intake/suggestions.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import type { CommandExecutionReply, CommandOutcome } from "../../app/commands/command-executor.js";

type ServedHeaderCandidate = z.infer<typeof ServedHeaderCandidateSchema>;
export type DetectedColumn = z.infer<typeof DetectedColumnSchema>;
type Suggestion = z.infer<typeof SuggestionSchema>;
type UnsettledOutcome = Exclude<CommandOutcome, { kind: "confirmed" }>;

export type CommandProblem =
  | Readonly<{ kind: "rejected"; code: string; message: string; detail?: string }>
  | Readonly<{ kind: "confirmation-required"; message: string; detail?: string }>
  | Readonly<{ kind: "conflict"; applied: boolean; currentVersion?: number; message: string; detail?: string }>
  | Readonly<{ kind: "not-sent" | "lost-reply"; message: string; cause?: unknown }>
  | Readonly<{ kind: "unverified"; message: string; cause?: unknown; checkBlocked?: true }>;

type IntakeProblemView = Readonly<{
  title: string;
  body: string;
  action: "check" | "reload" | undefined;
  facts: { key: string; value: string }[];
}>;

export const INTAKE_STATUS_COPY = Object.freeze({
  pending: "Waiting for Relay to answer…",
  reloading: "Reading the latest session…",
  readFailed: "Could not read the latest session.",
  check: "Check what happened",
  reload: "Reload the session",
  retry: "Retry reading the session",
  details: "Details",
});

export function intakeStatusAnnouncement(pending: string | null, readFailed: boolean, reloading: boolean): string | undefined {
  if (pending !== null) return INTAKE_STATUS_COPY.pending;
  if (readFailed) return INTAKE_STATUS_COPY.readFailed;
  return reloading ? INTAKE_STATUS_COPY.reloading : undefined;
}

const CHECK_BODY = "It may or may not have been saved. Check from the original dashboard session. Checking never repeats the step. If the result stays unknown, keep the step on hold and ask for help verifying it.";

const PROBLEM_TEXT = {
  rejected: ["Relay refused this step", "Nothing was saved. Open Details to read Relay’s reason."],
  "confirmation-required": ["Relay asked for a confirmation", "Nothing was saved. This screen cannot give that confirmation. Details shows what Relay asked."],
  conflict: ["The session changed elsewhere", "Nothing was saved. Reload the session to see the latest version, then repeat your step if it still applies."],
  superseded: ["Saved, but the session changed again", "Your step was saved, then another change followed. Reload the session to see the latest version."],
  "not-sent": ["This step was not sent", "Nothing was saved. You can do the step again."],
  "lost-reply": ["No answer arrived for this step", CHECK_BODY],
  unverified: ["Relay’s answer could not be confirmed", CHECK_BODY],
} as const;

function servedDetail(reply: CommandExecutionReply | undefined): { readonly detail?: string } {
  return reply !== undefined && "message" in reply && typeof reply.message === "string" ? { detail: reply.message } : {};
}

export function intakeCommandProblem(outcome: UnsettledOutcome): CommandProblem {
  const attempt = commandAttemptView(outcome);
  const message = outcome.feedback.text;
  const detail = servedDetail(outcome.reply);
  switch (attempt.view) {
    case "rejected": return { kind: "rejected", code: attempt.code, message, ...detail };
    case "confirmation-required": return { kind: "confirmation-required", message, ...detail };
    case "conflict": {
      const version = attempt.currentVersion === undefined ? {} : { currentVersion: attempt.currentVersion };
      return { kind: "conflict", applied: false, message, ...detail, ...version };
    }
    case "superseded": return { kind: "conflict", applied: true, message };
    case "call-refused": case "not-sent": return { kind: "not-sent", message, cause: outcome };
    case "unknown": {
      const lost = outcome.reply === undefined && attempt.feedback.code === "COMMAND_OUTCOME_UNCERTAIN";
      return { kind: lost ? "lost-reply" : "unverified", message, cause: outcome };
    }
    default: return { kind: "unverified", message, cause: outcome };
  }
}

function problemFacts(problem: CommandProblem): IntakeProblemView["facts"] {
  const facts: { key: string; value: string }[] = [];
  if ("detail" in problem && problem.detail !== undefined) facts.push({ key: "Relay’s reason", value: problem.detail });
  if (problem.kind === "rejected") facts.push({ key: "Reason code", value: problem.code });
  if (problem.kind === "conflict" && problem.currentVersion !== undefined) {
    facts.push({ key: "Latest session version", value: String(problem.currentVersion) });
  }
  return facts;
}

export function intakeProblemView(problem: CommandProblem): IntakeProblemView {
  if (problem.kind === "unverified" && problem.checkBlocked) return {
    title: "This dashboard session can’t check the earlier step",
    body: "The step’s result is still unknown. Check from the dashboard session that sent it, or ask for help verifying the result before repeating the step.",
    action: "check",
    facts: [],
  };
  const [title, body] = PROBLEM_TEXT[problem.kind === "conflict" && problem.applied ? "superseded" : problem.kind];
  const action = problem.kind === "conflict" ? "reload" : problem.kind === "lost-reply" || problem.kind === "unverified" ? "check" : undefined;
  return { title, body, action, facts: problemFacts(problem) };
}

function canRestoreFocus(element: Element | null): element is HTMLElement {
  return element instanceof HTMLElement && element !== document.body && element.isConnected && !element.matches(":disabled");
}

function focusLost(): boolean {
  return !canRestoreFocus(document.activeElement);
}

function settleFocus(holder: HTMLElement, trigger: Element | null): void {
  if (!holder.isConnected || (document.activeElement !== holder && !focusLost())) return;
  if (holder.querySelector("[data-intake-problem]") !== null || holder.querySelector('[role="status"]')?.textContent) {
    if (focusLost()) holder.focus();
    return;
  }
  if (trigger !== holder && canRestoreFocus(trigger)) trigger.focus();
  if (document.activeElement === holder || focusLost()) {
    holder.parentElement?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }
}

export function holdStatusFocus(node: HTMLElement | null): (() => void) | undefined {
  const holder = node?.closest<HTMLElement>("[data-intake-status]");
  if (holder === null || holder === undefined) return undefined;
  const trigger = document.activeElement;
  if (focusLost()) holder.focus();
  return () => {
    queueMicrotask(() => settleFocus(holder, trigger));
  };
}

export const INTAKE_STATE_LABEL: Record<IntakeSessionWire["state"], string> = {
  mapping: "Matching columns",
  validated: "Rows checked",
  enqueued: "Runs started",
  discarded: "Discarded",
};

const SUGGESTION_WHY_LABEL: Record<Suggestion["why"][number], string> = {
  "alias-exact": "Known column name",
  "label-exact": "Same as the field name",
  "token-overlap": "Similar name",
  "samples-parse": "Values fit this field",
};

export function lockReason(session: IntakeSessionWire, busy: boolean): string | undefined {
  if (session.state === "enqueued") return "This file already became runs.";
  if (session.state === "discarded") return "This session was discarded.";
  return busy ? "Waiting for the last change to finish." : undefined;
}

export function sourceLabel(session: IntakeSessionWire): string {
  return session.sourceName ?? "File name not saved";
}

export function headerReasonSentence(reason: IntakeSessionWire["headerDiscoveryReason"], settled: number | null): string {
  if (settled === null) {
    if (reason === "no-rows") return "This sheet has no filled row to read column names from.";
    if (reason === "ambiguous-candidates") {
      return "Two rows look equally likely. Pick the row that holds the column names.";
    }
    return "Relay could not tell which row holds the column names. Pick one.";
  }
  return reason === "preselected"
    ? "Relay chose this row. Change it if the column names are in another row."
    : "You chose this row.";
}

export function headerCandidateOptionLabel(candidate: ServedHeaderCandidate): string {
  const preview = candidate.cells.filter((cell) => cell.length > 0).slice(0, 6).join(" · ");
  return `Row ${String(candidate.rowIndex + 1)}: ${preview}`;
}

export function columnLabel(column: DetectedColumn): string {
  const header = column.header.trim().length === 0 ? "(blank header)" : column.header;
  return column.occurrence === 1 ? header : `${header} (#${String(column.occurrence)})`;
}

export function suggestionProposalText(proposal: Suggestion): string {
  return proposal.why.map((entry) => SUGGESTION_WHY_LABEL[entry]).join(" · ");
}

export function layoutMetaItems(session: IntakeSessionWire): string[] {
  const fingerprint = layoutFingerprint(session);
  if (session.headerRowIndex === null || fingerprint === undefined) return [];
  return [`Header row ${String(session.headerRowIndex + 1)}`];
}

export function layoutFingerprint(session: IntakeSessionWire): string | undefined {
  if (session.headerRowIndex === null || session.headerFingerprint === null) return undefined;
  return session.headerFingerprint;
}

export type IntakeTab = "mapping" | "review" | "manifest" | "rerun";

export function intakeTab(value: string): IntakeTab {
  if (value === "mapping" || value === "review" || value === "manifest" || value === "rerun") return value;
  throw new Error(`intake workspace received an undeclared tab value: ${value}`);
}
