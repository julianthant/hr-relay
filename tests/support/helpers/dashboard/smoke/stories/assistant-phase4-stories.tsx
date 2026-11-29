/** Phase 4 reply frames the operator picks between: failure patterns, cross-checks and PDF batches. Each frame has a prose and a list variant. */
import { defineSurface, type Story } from "../story-catalogue.js";
import { scene } from "./assistant-reply-parts-stories.js";

const ID = "00000000-0000-4000-8000-0000000000c1";
const DAY = "2026-11-28";
const plain = (text: string) => ({ kind: "plain", text });
const bold = (text: string) => ({ kind: "bold", text });
const say = (...runs: unknown[]) => ({ kind: "text", runs });
const list = (...items: unknown[][]) => ({ kind: "bullets", items });
const run = (label: string, n: number) => ({ kind: "link", label, target: { kind: "run", runId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, day: DAY, section: "failure" } });
const changed = (sheet: string, ucpath: string) => ({ kind: "value", previous: sheet, value: ucpath });
const links = (runs: readonly number[]) => runs.flatMap((n, at) => [...(at === 0 ? [] : [plain(", ")]), run(`Run ${String(n - 100)}`, n)]);
const FAILS = [
  { step: "Submit termination", reason: "UCPath page did not load", count: 6, runs: [101, 102, 103] },
  { step: "Verify employee", reason: "EID not found", count: 4, runs: [104, 105] },
  { step: "Find transaction", reason: "Duo timed out", count: 2, runs: [106] },
] as const;
const DIFFS = [
  { person: "Dana Whitfield", field: "Job code", sheet: "4210", ucpath: "4215", n: 201 },
  { person: "Marcus Oyelaran", field: "Effective date", sheet: "10/30/2026", ucpath: "11/02/2026", n: 202 },
  { person: "Priya Raman", field: "Department", sheet: "BIOL", ucpath: "CHEM", n: 203 },
] as const;
const PDFS = [{ name: "separations-batch-1.pdf", pages: 42, rows: 18 }, { name: "separations-batch-2.pdf", pages: 97, rows: 41 }, { name: "scans-october.pdf", pages: 120, rows: 55 }] as const;
const pdfRow = (file: typeof PDFS[number]) => [bold(file.name), plain(` · ${String(file.pages)} pages · ${String(file.rows)} rows`)];
const pdfSentence = (files: readonly typeof PDFS[number][]) => say(...files.flatMap((file, at) => [...(at === 0 ? [] : [plain("; ")]), bold(file.name), plain(` — ${String(file.pages)} pages, ${String(file.rows)} rows`)]), plain("."));
const chip = (label: string, meta: string) => ({ kind: "session", runId: ID, label, meta });
const running = (label: string, meta: string) => ({ runId: ID, rowRevision: 1, label, meta, state: "running",
  stop: { runId: ID, descriptor: { kind: "command", key: "cancel", command: "cancel", label: "Stop", expectedVersion: 1, intent: "destructive", placement: ["footer"] } } });

const PATTERN = {
  prose: scene("Prose: a paragraph names the worst step, then the rest", [say(plain("In the last 7 days "), bold("12 runs failed"), plain(". Most failed at "), bold("Submit termination"), plain(": UCPath did not load in 6 runs ("), ...links([101, 102, 103]),
    plain("). Verify employee failed 4 times because the EID was not found ("), ...links([104, 105]), plain("), and Find transaction failed twice when Duo timed out ("), ...links([106]), plain(")."))]),
  list: scene("List: one bullet per step and reason", [say(plain("In the last 7 days "), bold("12 runs failed"), plain(", by step and reason:")),
    list(...FAILS.map(row => [bold(row.step), plain(` · ${row.reason} · ${String(row.count)} runs — `), ...links(row.runs)]))]),
};
const PATTERN_NONE = {
  prose: scene("Prose: one sentence", [say(plain("No runs failed in the last 7 days. "), bold("48 runs"), plain(" finished without a failure."))]),
  list: scene("List: a sentence and the counts", [say(plain("Nothing failed in the last 7 days.")), list([plain("48 runs finished")], [plain("0 failed, 0 partial")])]),
};
const CROSSCHECK_RUNNING = {
  prose: scene("Prose: chip counts rows checked", [say(plain("Checking the October separations sheet against UCPath. I'll list only the rows that differ.")), chip("Cross-check · October separations", "60 of 200 rows checked")],
    running("Cross-check · October separations", "60 of 200 rows checked")),
  list: scene("List: chip adds time left", [say(plain("Checking the October separations sheet against UCPath. I'll list only the rows that differ.")), chip("Cross-check · October separations", "60 of 200 rows · about 4 min left")],
    running("Cross-check · October separations", "60 of 200 rows · about 4 min left")),
};
const CROSSCHECK_DIFFS = {
  prose: scene("Prose: one sentence per differing row", [say(plain("Checked 200 rows. "), bold("3 differ"), plain(" from UCPath; the other 197 match.")),
    ...DIFFS.map(row => say(bold(row.person), plain(` · ${row.field}: `), changed(row.sheet, row.ucpath), plain(" ("), run(`Run ${String(row.n - 200)}`, row.n), plain(")")))]),
  list: scene("List: one bullet per differing row", [say(plain("Checked 200 rows. "), bold("3 differ"), plain(" from UCPath:")),
    list(...DIFFS.map(row => [bold(row.person), plain(` · ${row.field} `), changed(row.sheet, row.ucpath), plain(" · "), run(`Run ${String(row.n - 200)}`, row.n)])), say(plain("The other 197 rows match."))]),
};
const CROSSCHECK_CLEAN = {
  prose: scene("Prose: one sentence", [say(plain("Checked 200 rows against UCPath. "), bold("No differences"), plain(" — every row matches."))]),
  list: scene("List: a sentence and the counts", [say(plain("Checked 200 rows against UCPath:")), list([plain("200 match")], [plain("0 differ")])]),
};
const PDF_BATCH = {
  prose: scene("Prose: one sentence names every PDF", [say(plain("Found "), bold("3 PDFs"), plain(" in the folder. Each becomes one OCR run.")), pdfSentence(PDFS), say(plain("Reply yes to start all three."))]),
  list: scene("List: one bullet per PDF", [say(plain("Found "), bold("3 PDFs"), plain(". I'll start one run per PDF:")), list(...PDFS.map(pdfRow)), say(plain("Reply yes to start them."))]),
};
const PDF_REFUSED = {
  prose: scene("Prose: the refusal first", [say(plain("I can start "), bold("2 of the 3 PDFs"), plain(". "), bold("scans-october.pdf"), plain(" has 140 pages, over the 120-page limit, so I left it out. Split it and ask again.")),
    pdfSentence(PDFS.slice(0, 2)), say(plain("Reply yes to start those two."))]),
  list: scene("List: the refused PDF is the last bullet", [say(plain("I can start "), bold("2 of the 3 PDFs"), plain(":")),
    list(...PDFS.slice(0, 2).map(pdfRow), [bold("scans-october.pdf"), plain(" · 140 pages · refused, over the 120-page limit")]), say(plain("Reply yes to start the two; split the third and ask again."))]),
};

export const ASSISTANT_PHASE4_STORIES = defineSurface("assistant-phase4", { pattern: PATTERN, "pattern-none": PATTERN_NONE, "crosscheck-running": CROSSCHECK_RUNNING,
  "crosscheck-diffs": CROSSCHECK_DIFFS, "crosscheck-clean": CROSSCHECK_CLEAN, "pdf-batch": PDF_BATCH, "pdf-refused": PDF_REFUSED } satisfies Record<string, Record<string, Story>>);
