import { ASSISTANT_FAILURES, type AssistantFailureCode, type AssistantInline, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import { searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import { collapseWhitespace, parseUsOrIsoDate } from "../../models/fields/cell-coercion.js";
import type { RunRecord } from "../../models/run/record.js";
import { LocalDateSchema } from "../../rules/identity/ids.js";
import type { CrossCheckObservation, CrossCheckReply } from "./separations-cross-check.js";

export const counted = (count: number, one: string, many: string) => `${String(count)} ${count === 1 ? one : many}`;
export const stopUnconfirmedText = (count: number) => `Stop not confirmed for ${counted(count, "run", "runs")}.`;

const plain = (text: string) => ({ kind: "plain" as const, text });
const bold = (text: string) => ({ kind: "bold" as const, text });
const text = (...runs: AssistantInline[]) => ({ kind: "text" as const, runs });
export const crossCheckNotice = (sentence: string): CrossCheckReply => ({ modelText: sentence, parts: [text(plain(sentence))] });

function nameKey(value: string): string {
  const [family, given, extra] = value.split(",");
  return collapseWhitespace(given === undefined || extra !== undefined ? value : `${given.trim()} ${family.trim()}`).toLowerCase();
}

export function checkRunLink({ run }: Readonly<{ run: RunRecord }>): AssistantInline {
  const { runId, enqueuedAt } = run.envelope;
  return { kind: "link", label: run.runNumber === undefined ? "Logs" : `Run ${String(run.runNumber)}`,
    target: { kind: "run", runId, day: LocalDateSchema.parse(searchPartitionDay(new Date(enqueuedAt))), section: "logs" } };
}

function appendRows(parts: AssistantReplyPart[], rows: AssistantInline[][]): void {
  for (let index = 0; index < rows.length; index += 20) parts.push({ kind: "bullets", report: "separations-cross-check", items: rows.slice(index, index + 20) });
}

function compareRows(observations: readonly CrossCheckObservation[]) {
  const differences: AssistantInline[][] = [], missing: AssistantInline[][] = [];
  let matches = 0, unavailable = 0;
  for (const observation of observations) {
    const { row, result: outcome } = observation;
    if (outcome.state === "not-found") missing.push([bold(row.fields.name), plain(` · ${row.position} · `), checkRunLink(observation)]);
    if (outcome.state === "unavailable") unavailable++;
    if (outcome.state !== "found") continue;
    const changed: AssistantInline[] = [];
    const add = (label: string, previous: string, value: string) => changed.push(plain(` · ${label} `), { kind: "value", previous, value });
    if (row.fields.eid !== outcome.fields.eid) add("EID", row.fields.eid, outcome.fields.eid);
    const nameDiffers = nameKey(row.fields.name) !== nameKey(outcome.fields.name);
    if (nameDiffers) add("Name", row.fields.name, outcome.fields.name);
    const ucpathDate = outcome.fields.date === "None" ? "None" : parseUsOrIsoDate(outcome.fields.date, observation.run.envelope.enqueuedAt);
    if (row.dateKey !== ucpathDate) add("Termination date", row.fields.date, outcome.fields.date);
    if (changed.length === 0) matches++;
    else differences.push([bold(nameDiffers ? row.position : row.fields.name), ...changed, plain(" · "), checkRunLink(observation)]);
  }
  return { matches, unavailable, differences, missing };
}

export function renderSeparationsCrossCheck(result: Readonly<{ observations: readonly CrossCheckObservation[]; stopped: boolean;
  startRefusal: AssistantFailureCode | undefined; stopUnconfirmed: number }>, total: number): CrossCheckReply {
  const { matches, unavailable, differences, missing } = compareRows(result.observations);
  const checked = matches + differences.length + missing.length;
  const lead = `${result.stopped ? "Stopped. " : ""}Checked ${checked === total ? "" : `${String(checked)} of `}${counted(total, "row", "rows")} against UCPath.`;
  const parts: AssistantReplyPart[] = [text(plain(lead))];
  if (differences.length > 0) {
    parts[0] = text(plain(`${lead} `), bold(`${String(differences.length)} differ`), plain(" from UCPath."));
    appendRows(parts, differences);
    parts.push(text(plain(`${String(matches)} match.`)));
  } else parts.push({ kind: "bullets", items: [[plain(`${String(matches)} match`)], [plain("0 differ")]] });
  if (missing.length > 0) {
    parts.push(text(bold(`${String(missing.length)} not found in UCPath.`)));
    appendRows(parts, missing);
  }
  if (checked < total) parts.push(text(plain(`${String(total - checked)} unchecked.`)));
  if (unavailable > 0) parts.push(text(plain(`Verified UCPath results were unavailable for ${String(unavailable)} ${unavailable === 1 ? "row" : "rows"}.`)));
  if (result.startRefusal !== undefined) parts.push(text(plain(`Could not start the remaining checks. ${ASSISTANT_FAILURES[result.startRefusal]}`)));
  if (result.stopUnconfirmed > 0) parts.push(text(plain(stopUnconfirmedText(result.stopUnconfirmed))));
  return { parts, modelText: `${lead} ${String(matches)} match. ${String(differences.length)} differ. ${String(missing.length)} not found.` };
}
