import type { z } from "zod";
import type { ServedHeaderCandidateSchema } from "../../../rules/intake/header-discovery.js";
import type { DetectedColumnSchema } from "../../../models/intake/mapping.js";
import type { SuggestionSchema } from "../../../models/intake/suggestions.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { shortHash } from "../shared/status/format.js";

type ServedHeaderCandidate = z.infer<typeof ServedHeaderCandidateSchema>;
export type DetectedColumn = z.infer<typeof DetectedColumnSchema>;
type Suggestion = z.infer<typeof SuggestionSchema>;

const SUGGESTION_WHY_LABEL: Record<Suggestion["why"][number], string> = {
  "alias-exact": "known header",
  "label-exact": "matches the field label",
  "token-overlap": "words in common",
  "samples-parse": "its values parse",
};

export function lockReason(session: IntakeSessionWire, busy: boolean): string | undefined {
  if (session.state === "enqueued") return "This file already became runs.";
  if (session.state === "discarded") return "This session was discarded.";
  return busy ? "Waiting for the last change to finish." : undefined;
}

export function sourceLabel(session: IntakeSessionWire): string {
  return session.sourceName ?? "(this session predates file names)";
}

export function headerReasonSentence(reason: IntakeSessionWire["headerDiscoveryReason"], settled: number | null): string {
  if (settled === null) {
    if (reason === "no-rows") return "This sheet has no non-empty row to read headers from.";
    if (reason === "ambiguous-candidates") {
      return "Two rows rank the same, so nothing was chosen for you — pick the header row.";
    }
    return "No row was confidently a header, so nothing was chosen for you — pick one.";
  }
  return reason === "preselected"
    ? "Chosen by ranking, and changeable — every column below is read relative to it."
    : "You chose this row; every column below is read relative to it.";
}

export function headerCandidateOptionLabel(candidate: ServedHeaderCandidate): string {
  const preview = candidate.cells.filter((cell) => cell.length > 0).slice(0, 6).join(" · ");
  return `row ${String(candidate.rowIndex + 1)} · confidence ${candidate.confidence.toFixed(2)} — ${preview}`;
}

export function columnLabel(column: DetectedColumn): string {
  const header = column.header.trim().length === 0 ? "(blank header)" : column.header;
  return column.occurrence === 1 ? header : `${header} (#${String(column.occurrence)})`;
}

export function suggestionProposalText(proposal: Suggestion): string {
  const why = proposal.why.map((entry) => SUGGESTION_WHY_LABEL[entry]).join(", ");
  return `${why} (${proposal.score.toFixed(2)})`;
}

export function layoutMetaItems(session: IntakeSessionWire): string[] {
  const fingerprint = layoutFingerprint(session);
  if (session.headerRowIndex === null || fingerprint === undefined) return [];
  return [
    `header row ${String(session.headerRowIndex + 1)}`,
    `layout ${shortHash(fingerprint)}`,
  ];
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
