import { directIdentifierDisplay } from "../../rules/redaction/redaction.js";
import { ErrorCatalogCodeSchema } from "../../models/failures/error-catalog.js";
import { ASSISTANT_FAILURES, type AssistantFailureCode, type AssistantInline, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import { assistantFailurePart } from "./replies.js";
import { checkRunLink, counted, stopUnconfirmedText } from "./separations-cross-check-reply.js";
import type { CrossCheckReply } from "./separations-cross-check.js";
import type { WorksheetCheckOutcome, WorksheetCheckRow } from "./worksheet-check.js";
import type { CheckFollowUp } from "./worksheet-check-intent.js";
import type { RetainedCheck } from "./worksheet-check-plan.js";
import type { WorksheetSourceRow } from "./worksheet-check-scope.js";

export const CHECK_WORDING = {
  "relay-filing": {
    against: "Relay's retained Emergency Contact filing run history (all available dates)", found: "filed by Relay", missing: "with no verified Relay upload in retained runs",
    caveat: "Earlier or deleted runs may be unavailable. A missing verified Relay upload does not show that OnBase lacks the document." },
  "onbase-presence": { against: "Emergency Contact documents in OnBase", found: "on file in OnBase", missing: "not on file in OnBase",
    caveat: "This shows what OnBase returned during this check. It does not show who filed a document." },
} as const;
const run = (kind: "plain" | "bold", text: string): AssistantInline => ({ kind, text });
const sentence = (kind: "plain" | "bold", text: string): AssistantReplyPart => ({ kind: "text", runs: [run(kind, text)] });
const positions = (rows: readonly WorksheetSourceRow[]) => rows.map(row => row.position).join(", ");

export const worksheetCheckSourcePart = ({ worksheetName, workbookName }: Pick<WorksheetCheckOutcome, "worksheetName" | "workbookName">): AssistantReplyPart =>
  ({ kind: "text", runs: [run("plain", "Worksheet "), run("bold", worksheetName), run("plain", " in workbook "), run("bold", workbookName), run("plain", ".")] });

export const checkInstant = (instant: string) => `${instant.slice(0, 16).replace("T", " ")} UTC`;

function rowItem(row: WorksheetCheckRow): AssistantInline[] {
  return [run("bold", `EID ${directIdentifierDisplay(row.eid)}`), run("plain", ` · ${positions(row.rows)}`),
    ...(row.run === undefined ? [] : [run("plain", " · "), checkRunLink({ run: row.run })])];
}

function appendSection(parts: AssistantReplyPart[], heading: string, items: readonly AssistantInline[][]): void {
  if (items.length === 0) return;
  parts.push(sentence("bold", heading));
  for (let index = 0; index < items.length; index += 20) parts.push({ kind: "bullets", report: "worksheet-check", items: items.slice(index, index + 20) });
}

export function renderWorksheetCheck(outcome: WorksheetCheckOutcome): CrossCheckReply {
  const wording = CHECK_WORDING[outcome.source], inState = (state: WorksheetCheckRow["state"]) => outcome.rows.filter(row => row.state === state);
  const found = inState("found"), missing = inState("not-found"), uncertain = inState("uncertain"), failed = inState("failed"), unchecked = inState("unchecked");
  const total = outcome.rows.length, checked = total - unchecked.length;
  const checkedCount = `${checked === total ? "" : `${String(checked)} of `}${counted(total, "employee", "employees")}`;
  const lead = `${outcome.stopped ? "Stopped. " : ""}Checked ${checkedCount} from ${counted(outcome.sourceRows, "row", "rows")} `
    + `in worksheet ${String(outcome.worksheet)} against ${wording.against}.`;
  const parts: AssistantReplyPart[] = [sentence("plain", lead), worksheetCheckSourcePart(outcome), sentence("plain", `${String(found.length)} ${wording.found}.`)];
  appendSection(parts, `${String(missing.length)} ${wording.missing}.`, missing.map(rowItem));
  if (missing.length > 0 || outcome.source === "onbase-presence" && found.length > 0) parts.push(sentence("plain", wording.caveat));
  appendSection(parts, `${String(uncertain.length)} uncertain. Open each run to review it.`, uncertain.map(rowItem));
  appendSection(parts, `${String(failed.length)} failed to check.`, failed.map(rowItem));
  appendSection(parts, `${String(unchecked.length)} unchecked.`, unchecked.map(rowItem));
  if (outcome.invalid.length > 0) parts.push(sentence("plain", `Skipped, no valid Employee ID: ${positions(outcome.invalid)}.`));
  if (outcome.startRefusal !== undefined) {
    parts.push(sentence("plain", `Could not start the remaining checks. ${ASSISTANT_FAILURES[outcome.startRefusal]}`));
    if (outcome.startRefusal === "ASSISTANT_PROPOSAL_REFUSED") {
      parts.push(sentence("plain", "If one person already has a lookup running, that group and any later groups remain unchecked."));
    }
  }
  const unconfirmed = outcome.stopUnconfirmed === 0 ? "" : ` ${stopUnconfirmedText(outcome.stopUnconfirmed)}`;
  if (unconfirmed !== "") parts.push(sentence("plain", unconfirmed.trim()));
  const counts = [`${String(found.length)} ${wording.found}.`, `${String(missing.length)} ${wording.missing}.`, `${String(uncertain.length)} uncertain.`,
    `${String(failed.length)} failed.`, `${String(outcome.invalid.length)} skipped.`];
  return { parts, modelText: `${lead} ${counts.join(" ")}${unconfirmed}` };
}

type ListedState = Exclude<CheckFollowUp, "export">;
const LISTED = { uncertain: "uncertain", failed: "failed to check", unchecked: "unchecked" } as const;

export function renderCheckFollowUp({ outcome, checkedAt }: RetainedCheck, state: ListedState): CrossCheckReply {
  const wording = CHECK_WORDING[outcome.source], lead = `From the check of worksheet ${String(outcome.worksheet)} at ${checkInstant(checkedAt)}, against ${wording.against}:`;
  if (state === "invalid") {
    const summary = `${String(outcome.invalid.length)} rows without a valid Employee ID.`;
    return { modelText: `${lead} ${summary}`, parts: [sentence("plain", lead), worksheetCheckSourcePart(outcome), sentence("bold", summary),
      ...(outcome.invalid.length === 0 ? [] : [sentence("plain", positions(outcome.invalid))])] };
  }
  const rows = outcome.rows.filter(row => row.state === state);
  const label = state === "found" ? wording.found : state === "not-found" ? wording.missing : LISTED[state];
  const summary = `${String(rows.length)} ${label}.`;
  const parts: AssistantReplyPart[] = [sentence("plain", lead), worksheetCheckSourcePart(outcome)];
  if (rows.length === 0) parts.push(sentence("bold", summary));
  appendSection(parts, summary, rows.map(rowItem));
  if (state === "not-found" && rows.length > 0) parts.push(sentence("plain", wording.caveat));
  return { modelText: `${lead} ${summary}`, parts };
}

export type CheckStage = "waiting" | "checking" | "lookups";
const STOPPED: Readonly<Record<CheckStage, string>> = {
  waiting: "The check did not start. Ask again to get a new proposal.",
  checking: "The check stopped before it finished. Ask again to get a new proposal.",
  lookups: "The check stopped before it finished. Some lookups may have run. See Sessions.",
};
const STATED_CAUSES: ReadonlySet<AssistantFailureCode> = new Set(["ASSISTANT_USAGE_LIMIT", "ASSISTANT_PLAN_DISABLED", "ASSISTANT_ACCOUNT_EXPIRED",
  "ASSISTANT_MODEL_UNAVAILABLE", "CHATGPT_RESOURCE_CLOSURE_UNPROVED", "ASSISTANT_CHAT_FULL", "ASSISTANT_ATTACHMENT_TOO_LARGE"]);
export function stoppedCheckReply(stage: CheckStage, reason: AssistantFailureCode, detail?: string): CrossCheckReply {
  const cause = detail ?? (STATED_CAUSES.has(reason) ? ASSISTANT_FAILURES[reason] : undefined);
  const text = cause === undefined ? STOPPED[stage] : `${STOPPED[stage]} ${cause}`;
  return { modelText: text, parts: [assistantFailurePart(ErrorCatalogCodeSchema.parse(reason), text)] };
}
