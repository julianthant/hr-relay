import { defineSurface, type Story } from "../story-catalogue.js";
import { WORKSHEET_CHECK, WORKSHEET_SCOPE } from "./worksheet-check-stories.js";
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
const chip = (label: string, meta: string) => ({ kind: "session", runId: ID, label, meta });
const running = (label: string, meta: string) => ({ runId: ID, rowRevision: 1, label, meta, state: "running",
  stop: { runId: ID, descriptor: { kind: "command", key: "cancel", command: "cancel", label: "Stop", expectedVersion: 1, intent: "destructive", placement: ["footer"] } } });

const PATTERN = {
  list: scene("List: one bullet per step and reason", [say(plain("In the last 7 days "), bold("12 runs failed"), plain(", by step and reason:")),
    list(...FAILS.map(row => [bold(row.step), plain(` · ${row.reason} · ${String(row.count)} runs — `), ...links(row.runs)]))]),
};
const PATTERN_NONE = {
  list: scene("List: a sentence and the counts", [say(plain("Nothing failed in the last 7 days.")), list([plain("48 runs finished")], [plain("0 failed, 0 partial")])]),
};
const CROSSCHECK_RUNNING = {
  list: scene("List: chip adds time left", [say(plain("Checking the October separations sheet against UCPath. I'll list only the rows that differ.")), chip("Cross-check · October separations", "60 of 200 rows · about 4 min left")],
    running("Cross-check · October separations", "60 of 200 rows · about 4 min left")),
};
const CROSSCHECK_DIFFS = {
  list: scene("List: one bullet per differing row", [say(plain("Checked 200 rows. "), bold("3 differ"), plain(" from UCPath:")),
    list(...DIFFS.map(row => [bold(row.person), plain(` · ${row.field} `), changed(row.sheet, row.ucpath), plain(" · "), run(`Run ${String(row.n - 200)}`, row.n)])), say(plain("The other 197 rows match."))]),
};
const CROSSCHECK_CLEAN = {
  list: scene("List: a sentence and the counts", [say(plain("Checked 200 rows against UCPath:")), list([plain("200 match")], [plain("0 differ")])]),
};
const PDF_BATCH = {
  list: scene("Ten PDFs with page counts and one confirmation", [say(bold("Start Emergency Contact")),
    list(...Array.from({ length: 10 }, (_, index) => [
      { kind: "value", value: `scan-${String(index + 1)}.pdf` }, plain(` · ${String(index + 1)} ${index === 0 ? "page" : "pages"}`),
    ])), say(plain("Runs in a hidden browser, screenshots on.")), say(plain("Roster · Synthetic roster · People")),
    say(plain("Skip OnBase filing.")), say(plain("Runs for real and saves.")), say(plain("Reply yes to start all 10 runs."))], undefined, { proposal: { from: 0, state: "open" } }),
};
const PDF_REFUSED = {
  list: scene("List: the refused PDF is the last bullet", [say(plain("I can start "), bold("2 of the 3 PDFs"), plain(":")),
    list(...PDFS.slice(0, 2).map(pdfRow), [bold("scans-october.pdf"), plain(" · 140 pages · refused, over the 120-page limit")]), say(plain("Reply yes to start the two; split the third and ask again."))]),
};

export const ASSISTANT_PHASE4_STORIES = defineSurface("assistant-phase4", { pattern: PATTERN, "pattern-none": PATTERN_NONE, "crosscheck-running": CROSSCHECK_RUNNING,
  "crosscheck-diffs": CROSSCHECK_DIFFS, "crosscheck-clean": CROSSCHECK_CLEAN, "pdf-batch": PDF_BATCH, "pdf-refused": PDF_REFUSED,
  "worksheet-check": WORKSHEET_CHECK, "worksheet-scope": WORKSHEET_SCOPE } satisfies Record<string, Record<string, Story>>);
