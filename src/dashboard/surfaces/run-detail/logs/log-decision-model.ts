import { exactVerified, type UcpathFoundPresentation } from "./ucpath-found-model.js";
import type { CandidateTableWire, DecisionAnswerWire, DecisionOptionWire, RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import type { FailureDisplaySchema } from "../../../../models/dashboard/failure-display.js";
import type { LogScreenshot } from "./log-feed-model.js";
import type { RosterComparison } from "./roster-comparison-model.js";
import type { z } from "zod";
import { createContext, useContext, useState } from "react";

type FailureDisplayWire = z.infer<typeof FailureDisplaySchema>;

export type LogDecisionAnswer = Readonly<{ candidate?: string; typed?: string; date?: string; text?: string }>;

type ServedDraft = Readonly<{ checkId?: string; selected: string | undefined; answers: Readonly<Record<string, LogDecisionAnswer>> }>;
export const ServedDraftsContext = createContext<Map<string, ServedDraft> | undefined>(undefined);
export type LogDecision = Readonly<{
  title: string;
  state: "parked" | "failed" | "review" | "held" | "unconfirmed" | "loading" | "recorded" | "resolved";
  message?: string;
  findings?: UcpathFoundPresentation;
  writeKey?: string;
  attempt?: number;
  checkId?: string;
  attemptedAction?: string;
  lastCompleted?: string;
  field?: Readonly<{ label: string; value: string; outcome: string }>;
  caution?: string;
  comparison?: readonly Readonly<{ label: string; expected: string; observed: string }>[];
  screenshots?: readonly LogScreenshot[];
  unavailableCapture?: string;
  footer?: string;
  served?: RunDecisionWire;
  preview?: true;
  rosterComparison?: RosterComparison;
  answered?: DecisionAnswerWire;
  answerNoun?: string;
  answeredInput?: string;
}>;
export const LOG_DECISION_STATUS = {
  parked: { label: "Write parked", tone: "warning", className: "text-ui-warning" }, failed: { label: "Failed", tone: "danger", className: "text-ui-danger" }, review: { label: "Review", tone: "info", className: "text-ui-info" }, held: { label: "Held", tone: "warning", className: "text-ui-warning" }, unconfirmed: { label: "Unconfirmed", tone: "warning", className: "text-ui-warning" }, loading: { label: "Loading", tone: "muted", className: "text-ui-muted" }, recorded: { label: "Recorded", tone: "muted", className: "text-ui-muted" }, resolved: { label: "Resolved", tone: "muted", className: "text-ui-muted" },
} as const;

export const TYPED_ROW = "\u0001typed";

export const isCancelOption = (option: DecisionOptionWire): boolean => option.send.via === "row-action" && option.id === "cancel-run";
export const choiceOptions = (decision: RunDecisionWire): readonly DecisionOptionWire[] => decision.options.filter(option => !isCancelOption(option));
export const recommendedOption = (decision: RunDecisionWire): DecisionOptionWire | undefined => {
  const choices = choiceOptions(decision);
  const recommendation = choices.find(option => option.recommended);
  if (decision.type === "write-parked" || decision.type === "write-unknown" || decision.type === "read-back-failed") return recommendation;
  return recommendation ?? choices[0];
};

function typedPickRow(table: CandidateTableWire, typed: string): CandidateTableWire["rows"][number] | undefined {
  const value = typed.trim();
  if (table.typed === undefined || !new RegExp(table.typed.pattern, "u").test(value)) return undefined;
  return table.rows.find(row => row.eid === value || row.rowNumber === Number(value));
}
function candidateAnswerValid(table: CandidateTableWire, answer: LogDecisionAnswer): boolean {
  const picked = answer.candidate !== undefined && table.rows.some(row => row.id === answer.candidate);
  const typed = answer.typed !== undefined && answer.typed.trim() !== ""
    && typedPickRow(table, answer.typed) !== undefined;
  return picked !== typed;
}
function dateAnswerValid(value: string | undefined): boolean {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
export function decisionAnswerValid(option: DecisionOptionWire, answer: LogDecisionAnswer): boolean {
  const input = option.input;
  switch (input?.kind) {
    case "candidate": return candidateAnswerValid(input.table, answer);
    case "text": {
      const text = answer.text?.trim() ?? "";
      return text.length > 0 && (input.pattern === undefined || new RegExp(input.pattern, "u").test(text));
    }
    case "date": return dateAnswerValid(answer.date);
    case undefined: return true;
  }
}
export function answeredRow(option: DecisionOptionWire, answer: LogDecisionAnswer): CandidateTableWire["rows"][number] | undefined {
  if (option.input?.kind !== "candidate") return undefined;
  const table = option.input.table;
  if (answer.candidate !== undefined) return table.rows.find(row => row.id === answer.candidate);
  return answer.typed === undefined ? undefined : typedPickRow(table, answer.typed);
}

function eligible(findings: LogDecision["findings"], picked: string) {
  return findings?.state === "found" && findings.authoritative && findings.rows.some(row => row.transactionNumber === picked && exactVerified(row));
}

export function useServedDraft(served: RunDecisionWire, draftKey: string, { findings, checkId }: LogDecision) {
  const drafts = useContext(ServedDraftsContext);
  const [picked, setPicked] = useState<string>();
  const [draft, setDraft] = useState<ServedDraft>(() => {
    const stored = drafts?.get(draftKey);
    return { checkId, selected: stored?.selected ?? recommendedOption(served)?.id, answers: stored?.checkId === checkId ? stored?.answers ?? {} : {} };
  });
  const choices = choiceOptions(served);
  const option = choices.find(candidate => candidate.id === draft.selected) ?? recommendedOption(served);
  const prefill = option?.input?.kind === "text" ? option.input.prefill : undefined;
  const answer: LogDecisionAnswer = option === undefined ? {} : draft.answers[option.id] ?? (prefill === undefined ? {} : { text: prefill });
  const save = (next: ServedDraft) => {
    setDraft(next);
    drafts?.set(draftKey, next);
  };
  if (picked && (option?.id !== "saved" || !eligible(findings, picked))) setPicked(undefined);
  return [choices, option, picked ? { text: picked } : answer,
    (selected: string) => save({ ...draft, selected }),
    (next: LogDecisionAnswer, row?: string) => {
      setPicked(row);
      if (option !== undefined) save({ ...draft, selected: option.id, answers: { ...draft.answers, [option.id]: next } });
    },
  ] as const;
}

export type AnsweredKind = "done" | "retry" | "rejected" | "cancelled";
export function answeredOutcome(decision: Pick<LogDecision, "answered" | "answerNoun" | "answeredInput">): { outcome: string; kind: AnsweredKind } {
  const id = decision.answered?.optionId ?? "";
  const noun = decision.answerNoun ?? "Match";
  if (id === "cancel-run") return { outcome: "Run cancelled", kind: "cancelled" };
  if (decision.answeredInput !== undefined) return { outcome: `${noun} confirmed · ${decision.answeredInput}`, kind: "done" };
  if (id.startsWith("approve")) return { outcome: `${noun} approved`, kind: "done" };
  if (id.startsWith("reject")) return { outcome: `${noun} rejected`, kind: "rejected" };
  if (/^(retry|check-again$|reopen-browser$|sign-in-again$|recover$|resume$)/u.test(id)) return { outcome: "Retried", kind: "retry" };
  return { outcome: decision.answered?.label ?? "Resolved", kind: "done" };
}

export function failureCardFacts(display: FailureDisplayWire | undefined): Pick<LogDecision, "attemptedAction" | "lastCompleted" | "field"> {
  if (display === undefined) return {};
  return {
    ...(display.attemptedAction === undefined ? {} : { attemptedAction: display.attemptedAction }),
    ...(display.lastCompleted === undefined ? {} : { lastCompleted: display.lastCompleted }),
    ...(display.field === undefined ? {} : { field: display.field }),
  };
}
