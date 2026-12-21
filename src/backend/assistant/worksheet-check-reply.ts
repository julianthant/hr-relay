import { ASSISTANT_FAILURES, type AssistantInline, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import { checkRunLink } from "./separations-cross-check-reply.js";
import type { CrossCheckReply } from "./separations-cross-check.js";
import type { WorksheetCheckOutcome, WorksheetCheckRow, WorksheetSourceRow } from "./worksheet-check.js";

const WORDING = {
  "relay-filing": { against: "Relay's retained Emergency Contact filing run history (all available dates)", found: "filed by Relay", missing: "with no verified Relay upload in retained runs",
    caveat: "Earlier or deleted runs may be unavailable. A missing verified Relay upload does not show that OnBase lacks the document." },
  "onbase-presence": { against: "Emergency Contact documents in OnBase", found: "on file in OnBase", missing: "not on file in OnBase", caveat: undefined },
} as const;
const run = (kind: "plain" | "bold", text: string): AssistantInline => ({ kind, text });
const sentence = (kind: "plain" | "bold", text: string): AssistantReplyPart => ({ kind: "text", runs: [run(kind, text)] });
const positions = (rows: readonly WorksheetSourceRow[]) => rows.map(row => row.position).join(", ");

function rowItem(row: WorksheetCheckRow): AssistantInline[] {
  return [run("bold", `EID ${row.eid}`), run("plain", ` · ${positions(row.rows)}`),
    ...(row.run === undefined ? [] : [run("plain", " · "), checkRunLink({ run: row.run })])];
}

function appendSection(parts: AssistantReplyPart[], heading: string, items: readonly AssistantInline[][]): void {
  if (items.length === 0) return;
  parts.push(sentence("bold", heading));
  for (let index = 0; index < items.length; index += 20) parts.push({ kind: "bullets", report: "worksheet-check", items: items.slice(index, index + 20) });
}

export function renderWorksheetCheck(outcome: WorksheetCheckOutcome): CrossCheckReply {
  const wording = WORDING[outcome.source], inState = (state: WorksheetCheckRow["state"]) => outcome.rows.filter(row => row.state === state);
  const found = inState("found"), missing = inState("not-found"), uncertain = inState("uncertain"), failed = inState("failed"), unchecked = inState("unchecked");
  const total = outcome.rows.length, checked = total - unchecked.length;
  const lead = `${outcome.stopped ? "Stopped. " : ""}Checked ${String(checked)}${checked === total ? "" : ` of ${String(total)}`} employees from ${String(outcome.sourceRows)} rows in worksheet ${String(outcome.worksheet)} against ${wording.against}.`;
  const parts: AssistantReplyPart[] = [sentence("plain", lead), sentence("plain", `${String(found.length)} ${wording.found}.`)];
  appendSection(parts, `${String(missing.length)} ${wording.missing}.`, missing.map(rowItem));
  if (missing.length > 0 && wording.caveat !== undefined) parts.push(sentence("plain", wording.caveat));
  appendSection(parts, `${String(uncertain.length)} uncertain. Open each run to review it.`, uncertain.map(rowItem));
  appendSection(parts, `${String(failed.length)} failed to check.`, failed.map(rowItem));
  appendSection(parts, `${String(unchecked.length)} unchecked.`, unchecked.map(rowItem));
  if (outcome.invalid.length > 0) parts.push(sentence("plain", `Skipped rows without a valid Employee ID: ${positions(outcome.invalid)}.`));
  if (outcome.startRefusal !== undefined) parts.push(sentence("plain", `Could not start the remaining checks. ${ASSISTANT_FAILURES[outcome.startRefusal]}`));
  if (outcome.stopUnconfirmed > 0) parts.push(sentence("plain", `Stop could not be confirmed for ${String(outcome.stopUnconfirmed)} runs.`));
  return { parts, modelText: `${lead} ${String(found.length)} ${wording.found}. ${String(missing.length)} ${wording.missing}. ${String(uncertain.length)} uncertain. ${String(failed.length)} failed. ${String(outcome.invalid.length)} skipped.` };
}
