import type { IconName } from "../../../../models/workflow/presentation.js";
import type { NavbarSearchResult } from "./navbar-view-model.js";
import { UNOPENABLE_RUN_TAG } from "./search-run-status.js";

export type PaletteFilter = "all" | "actions" | "runs" | "workflows" | "spreadsheets";
export const PALETTE_FILTERS: readonly { id: PaletteFilter; label: string }[] = [
  { id: "all", label: "All" }, { id: "actions", label: "Actions" }, { id: "runs", label: "Runs" }, { id: "workflows", label: "Workflows" }, { id: "spreadsheets", label: "Spreadsheets" },
];
export type PaletteAction = "start" | "spreadsheets" | "records" | "explorer" | "analytics" | "settings";
export type PaletteWorkflow = Readonly<{ id: string; label: string; icon: IconName }>;
export type PaletteSheet = Readonly<{ id: string; name: string; detail: string }>;
export type PaletteRow =
  | Readonly<{ kind: "action"; id: PaletteAction; label: string }>
  | Readonly<{ kind: "run"; id: string; label: string; tag: string; result: NavbarSearchResult }>
  | Readonly<{ kind: "workflow"; id: string; label: string; icon: IconName }>
  | Readonly<{ kind: "sheet"; id: string; label: string; tag: string }>
  | Readonly<{ kind: "more"; id: "runs"; label: string }>;
export type PaletteSection = Readonly<{ id: Exclude<PaletteFilter, "all">; label: string; rows: readonly PaletteRow[] }>;

const ACTIONS: readonly Extract<PaletteRow, { kind: "action" }>[] = [
  { kind: "action", id: "start", label: "Start a run" }, { kind: "action", id: "spreadsheets", label: "Spreadsheets" }, { kind: "action", id: "records", label: "Records" }, { kind: "action", id: "explorer", label: "Explorer" }, { kind: "action", id: "analytics", label: "Analytics" }, { kind: "action", id: "settings", label: "Settings" },
];
const ALL_LIMIT = { actions: 6, runs: 5, workflows: 3, spreadsheets: 3 } as const;

const matches = (query: string, text: string) => query.split(/\s+/u).filter(Boolean).every(word => text.toLocaleLowerCase("en-US").includes(word));

const runText = (run: NavbarSearchResult) => `${run.subject} ${run.workflow} ${run.state} ${run.publicId ?? ""} ${run.id}`;
const runTag = (run: NavbarSearchResult) =>
  `${run.workflow} · ${run.unopenable ? UNOPENABLE_RUN_TAG : `${run.state.charAt(0).toLocaleUpperCase("en-US")}${run.state.slice(1)}`}`;
const runRow = (result: NavbarSearchResult): PaletteRow => ({ kind: "run", id: result.id, label: result.subject, tag: runTag(result), result });

export function paletteSections(input: {
  query: string; filter: PaletteFilter; runs: readonly NavbarSearchResult[]; totalMatches?: number | undefined; pageFailed?: boolean;
  workflows: readonly PaletteWorkflow[]; sheets: readonly PaletteSheet[];
}): readonly PaletteSection[] {
  const query = input.query.toLocaleLowerCase("en-US").trim();
  const trim = <T,>(id: keyof typeof ALL_LIMIT, rows: readonly T[]) => input.filter === "all" ? rows.slice(0, ALL_LIMIT[id]) : rows;
  const more: readonly PaletteRow[] = input.filter === "all" && !input.pageFailed && input.totalMatches !== undefined && input.totalMatches > Math.min(input.runs.length, ALL_LIMIT.runs)
    ? [{ kind: "more", id: "runs", label: `Show all ${input.totalMatches} runs` }] : [];
  const runs = input.runs.filter(run => input.totalMatches !== undefined || matches(query, runText(run))).map(runRow);
  const sections: PaletteSection[] = [
    { id: "actions", label: "Quick actions", rows: trim("actions", ACTIONS.filter(row => matches(query, row.label))) },
    { id: "runs", label: "Runs", rows: [...trim("runs", runs), ...more] },
    { id: "workflows", label: "Workflows", rows: trim("workflows", input.workflows.filter(flow => matches(query, flow.label)).map((flow): PaletteRow => ({ kind: "workflow", id: flow.id, label: flow.label, icon: flow.icon }))) },
    { id: "spreadsheets", label: "Spreadsheets", rows: trim("spreadsheets", input.sheets.filter(sheet => matches(query, sheet.name)).map((sheet): PaletteRow => ({ kind: "sheet", id: sheet.id, label: sheet.name, tag: sheet.detail }))) },
  ];
  return sections.filter(section => (input.filter === "all" || section.id === input.filter) && section.rows.length > 0);
}

export const paletteRowValue = (row: PaletteRow) => `${row.kind}:${row.id}`;
