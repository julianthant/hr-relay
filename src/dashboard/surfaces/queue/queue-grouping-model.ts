import { BAND_LABEL, sortQueueBand, type QueueHeadingKey, type QueueOrder } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import type { QueueSurfaceWire } from "./queue-model.js";

export type QueueGrouping = "none" | "status" | "run-type" | "started-by" | `fact:${string}`;

type DisplayRow = QueueSurfaceWire | QueueBatch;
type MembersOf = ReadonlyMap<string, readonly QueueSurfaceWire[]>;
type Group = Readonly<{ key: QueueHeadingKey; label: string; rows: readonly DisplayRow[] }>;
export type GroupChoice = Readonly<{ key: QueueGrouping; label: string }>;
type GroupSource = Readonly<{ label: string; valueOf: (run: QueueSurfaceWire) => string | undefined }>;

const SOURCES: readonly (GroupChoice & GroupSource)[] = [
  { key: "run-type", label: "Run type", valueOf: run => run.dryRun ? "Dry run" : "Live" },
  { key: "started-by", label: "Started by", valueOf: run => run.startedBy === undefined ? "You" : "Assistant" },
];

const FIXED: readonly GroupChoice[] = [{ key: "none", label: "None" }, { key: "status", label: "Status" }, ...SOURCES];
const FACT = "fact:";
const MIXED = Symbol("mixed");

function groupableFacts(run: QueueSurfaceWire) {
  return run.facts.state === "present" ? run.facts.value.filter(fact => fact.groupable === true) : [];
}

function groupSource(group: QueueGrouping): GroupSource | undefined {
  if (!group.startsWith(FACT)) return SOURCES.find(source => source.key === group);
  const label = group.slice(FACT.length);
  return { label, valueOf: run => groupableFacts(run).find(fact => fact.label === label)?.value };
}

export function groupChoices(runs: readonly QueueSurfaceWire[]): readonly GroupChoice[] {
  const labels = [...new Set(runs.flatMap(run => groupableFacts(run).map(fact => fact.label)))].sort((a, b) => a.localeCompare(b));
  return [...FIXED, ...labels.map(label => ({ key: `fact:${label}` as const, label }))];
}

export function shownGrouping(chosen: QueueGrouping, choices: readonly GroupChoice[]): QueueGrouping {
  return choices.some(choice => choice.key === chosen) ? chosen : "status";
}

function rowValue(row: DisplayRow, source: GroupSource, membersOf: MembersOf): string | typeof MIXED | undefined {
  const own = "kind" in row ? undefined : source.valueOf(row);
  if (own !== undefined) return own;
  const people = "kind" in row ? row.items.map(item => item.representative) : membersOf.get(String(row.runId)) ?? [];
  const values = [...new Set(people.map(run => source.valueOf(run)))];
  return values.length > 1 ? MIXED : values[0];
}

type Placing = Readonly<{ order: QueueOrder; nowIso: string; needsYou: (row: DisplayRow) => boolean }>;

function flatGroup(rows: readonly DisplayRow[], { order, nowIso, needsYou }: Placing): readonly Group[] {
  const first = sortQueueBand(rows.filter(needsYou), order, nowIso);
  return [{ key: null, label: "", rows: [...first, ...sortQueueBand(rows.filter(row => !needsYou(row)), order, nowIso)] }];
}

export function valueGroups(rows: readonly DisplayRow[], group: QueueGrouping, membersOf: MembersOf, placing: Placing): readonly Group[] {
  const source = groupSource(group);
  if (source === undefined) return flatGroup(rows, placing);
  const { order, nowIso, needsYou } = placing;
  const values = new Map(rows.map(row => [row, rowValue(row, source, membersOf)] as const));
  const names = [...new Set(values.values())].filter(value => typeof value === "string").sort((a, b) => a.localeCompare(b));
  const holding = (value: string | typeof MIXED | undefined) => sortQueueBand(rows.filter(row => !needsYou(row) && values.get(row) === value), order, nowIso);
  const absent = source.label.replace(/^\p{Lu}(?=\p{Ll})/u, letter => letter.toLowerCase());
  return [
    { key: "attention", label: BAND_LABEL.attention, rows: sortQueueBand(rows.filter(needsYou), order, nowIso) },
    ...names.map(name => ({ key: `value:${name}` as const, label: name, rows: holding(name) })),
    { key: "mixed", label: "Mixed", rows: holding(MIXED) },
    { key: "absent", label: `No ${absent}`, rows: holding(undefined) },
  ];
}
