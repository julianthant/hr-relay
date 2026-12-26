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

const runText = (run: NavbarSearchResult) => `${run.subject} ${run.workflow} ${run.state} ${run.publicId ?? ""} ${run.id}`;
const runTag = (run: NavbarSearchResult) =>
  `${run.workflow} · ${run.unopenable ? UNOPENABLE_RUN_TAG : `${run.state.charAt(0).toLocaleUpperCase("en-US")}${run.state.slice(1)}`}`;
const runRow = (result: NavbarSearchResult): PaletteRow => ({ kind: "run", id: result.id, label: result.subject, tag: runTag(result), result });

export function paletteSections(input: {
  query: string; filter: PaletteFilter; runs: readonly NavbarSearchResult[]; totalMatches?: number | undefined;
  workflows: readonly PaletteWorkflow[]; sheets: readonly PaletteSheet[];
}): readonly PaletteSection[] {
  const words = input.query.toLocaleLowerCase("en-US").trim().split(/\s+/u).filter(Boolean);
  function visible<T>(id: keyof typeof ALL_LIMIT, source: readonly T[], text?: (item: T) => string): T[] {
    if (input.filter !== "all" && input.filter !== id) return [];
    const rows: T[] = [];
    for (const item of source) {
      if (text && words.length) {
        const label = text(item).toLocaleLowerCase("en-US");
        if (!words.every(word => label.includes(word))) continue;
      }
      rows.push(item);
      if (input.filter === "all" && rows.length === ALL_LIMIT[id]) break;
    }
    return rows;
  }
  const runs = visible("runs", input.runs, input.totalMatches === undefined ? runText : undefined).map(runRow);
  if (input.filter === "all" && input.totalMatches !== undefined && input.totalMatches > runs.length) {
    runs.push({ kind: "more", id: "runs", label: `Show all ${input.totalMatches} runs` });
  }
  const sections: PaletteSection[] = [
    { id: "actions", label: "Quick actions", rows: visible("actions", ACTIONS, row => row.label) },
    { id: "runs", label: "Runs", rows: runs },
    { id: "workflows", label: "Workflows", rows: visible("workflows", input.workflows, flow => flow.label).map(flow => ({ ...flow, kind: "workflow" })) },
    { id: "spreadsheets", label: "Spreadsheets", rows: visible("spreadsheets", input.sheets, sheet => sheet.name)
      .map(sheet => ({ kind: "sheet", id: sheet.id, label: sheet.name, tag: sheet.detail })) },
  ];
  return sections.filter(section => section.rows.length > 0);
}

export const paletteRowValue = (row: PaletteRow) => `${row.kind}:${row.id}`;
