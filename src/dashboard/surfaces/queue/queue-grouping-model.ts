import { BAND_LABEL, sortQueueBand, type QueueHeadingKey, type QueueOrder } from "./queue-bands-model.js";
import type { QueueBatch } from "./queue-batches-model.js";
import { groupQueueAttempts } from "./queue-items-model.js";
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
  const people = "kind" in row ? row.items : groupQueueAttempts(membersOf.get(String(row.runId)) ?? []);
  const values = [...new Set(people.map(item => source.valueOf(item.representative)))];
  return values.length > 1 ? MIXED : values[0];
}

type Placing = Readonly<{ order: QueueOrder; nowIso: string; needsYou: (row: DisplayRow) => boolean }>;

export function valueGroups(rows: readonly DisplayRow[], group: QueueGrouping, membersOf: MembersOf, { order, nowIso, needsYou }: Placing): readonly Group[] {
  const sorted = (part: readonly DisplayRow[] = []) => sortQueueBand(part, order, nowIso);
  const byNeed = Map.groupBy(rows, row => needsYou(row));
  const first = sorted(byNeed.get(true));
  const others = byNeed.get(false) ?? [];
  const source = groupSource(group);
  if (source === undefined) return [{ key: null, label: "", rows: [...first, ...sorted(others)] }];
  const byValue = Map.groupBy(others, row => rowValue(row, source, membersOf));
  const names = [...byValue.keys()].filter(value => typeof value === "string").sort((a, b) => a.localeCompare(b));
  const absent = source.label.replace(/^\p{Lu}(?=\p{Ll})/u, letter => letter.toLowerCase());
  return [
    { key: "attention", label: BAND_LABEL.attention, rows: first },
    ...names.map(name => ({ key: `value:${name}` as const, label: name, rows: sorted(byValue.get(name)) })),
    { key: "mixed", label: "Mixed", rows: sorted(byValue.get(MIXED)) },
    { key: "absent", label: `No ${absent}`, rows: sorted(byValue.get(undefined)) },
  ];
}
