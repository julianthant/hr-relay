import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { DailyRecordsQuerySchema, type DailyRecord, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { sameDailyRecordsSelection } from "../../../client/index.js";
import { useDashboardClient, useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { formatMonthDay } from "../../../lib/date-format.js";
import { createRecordsRead, type Snapshot } from "./daily-records-read.js";
import { useRecordsQuery } from "./daily-records-selection.js";
import { useRecordsToday } from "./daily-records-today.js";

export function useDailyRecords() {
  const client = useDashboardClient();
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const readOnly = useDashboardReadOnlyReason();
  const { query, today: clockDay, opened, change, page: setPage, saveDefault } = useRecordsQuery();
  const parsed = DailyRecordsQuerySchema.safeParse(query);
  const owner = useMemo(() => ({ client, authority, readOnly }), [client, authority, readOnly]);
  const catalog = useRef<{ storeOwner: unknown; value: DailyRecordsWire } | undefined>(undefined);
  if (catalog.current?.storeOwner !== owner) catalog.current = undefined;
  const valid = parsed.success;
  const onSettled = useRef<(result: Snapshot) => void>(undefined);
  const store = useMemo(() => createRecordsRead(owner, valid ? query : undefined, result => onSettled.current?.(result)),
    [owner, query, valid]);
  const subscribe = useCallback((listener: () => void) => {
    saveDefault();
    return store.subscribe(listener);
  }, [saveDefault, store]);
  const snapshot = useSyncExternalStore(subscribe, store.snapshot, store.snapshot);
  if (snapshot.value) catalog.current = { storeOwner: owner, value: snapshot.value };
  const metadata = catalog.current?.value;
  const { today, settled, showToday, forget } = useRecordsToday({
    clockDay, served: metadata, opened, query, select: day => change({ month: day.slice(0, 7), from: day, to: day }),
  });
  onSettled.current = settled;
  const page = (offset: number) => {
    if (!snapshot.loading && !snapshot.failure && snapshot.exportFailure?.kind !== "stale" && snapshot.value) {
      setPage(offset, snapshot.value.selectionDigest);
    }
  };
  const retained = metadata && metadata.month === query.month && metadata.selectionDigest === query.selectionDigest
    && sameDailyRecordsSelection(metadata.selection, query);
  const presentation = valid && retained && !snapshot.value ? { ...snapshot, value: metadata } : snapshot;
  const retry = () => {
    if (query.selectionDigest !== undefined) change({});
    else store.read();
  };
  const edit = (patch: Parameters<typeof change>[0]) => {
    forget();
    change(patch);
  };
  return { query, today, valid, snapshot: presentation, metadata, change: edit, page, retry, showToday: () => showToday(store.read), download: store.download, readOnly };
}

export type DailyRecordsViewModel = ReturnType<typeof useDailyRecords>;

export function recordIdentityLabel({ person, identityRestricted, unavailableReason }: DailyRecord): string {
  if (identityRestricted) return "Identity restricted";
  if (unavailableReason === "older-evidence-format") return "Older evidence could not identify the person";
  if (unavailableReason === "identity-not-verified") return "Identity not verified by a lookup";
  if (!person) return "Unidentified";
  return person.label ?? "Identified · label unavailable";
}

export function recordJobLabel({ job, identityRestricted }: DailyRecord): string {
  if (!job || identityRestricted) return "Unavailable";
  const kind = job.kind === "position-number" ? "Position number" : "Employment record number";
  return `${kind} ${job.number}`;
}

export function groupRecordPage(rows: DailyRecordsWire["rows"]): DailyRecord[] {
  const workflows = new Map<string, Map<string, DailyRecord[]>>();
  for (const row of rows) {
    const people = workflows.get(row.workflowId) ?? new Map<string, DailyRecord[]>();
    const person = !row.identityRestricted && row.person ? row.person.key : recordIdentityLabel(row);
    const group = people.get(person) ?? [];
    group.push(row);
    people.set(person, group);
    workflows.set(row.workflowId, people);
  }
  return [...workflows.values()].flatMap(people => [...people.values()].flat());
}

export function monthDays(month: string): string[] {
  if (!/^\d{4}-\d{2}$/u.test(month)) return [];
  const count = new Date(`${month}-01T00:00:00Z`);
  if (!Number.isFinite(count.valueOf()) || count.toISOString().slice(0, 7) !== month) return [];
  count.setUTCMonth(count.getUTCMonth() + 1, 0);
  return Array.from({ length: count.getUTCDate() }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}

export function recordWorksheets({ query, today, snapshot }: DailyRecordsViewModel) {
  const days = monthDays(query.month).filter(day => day <= today);
  const { value, loading, failure } = snapshot;
  const currentWorkbook = !loading && !failure && value?.month === query.month
    ? value.workflows.find(workflow => workflow.workflowId === query.workflow) : undefined;
  const sheets = days.map(day => {
    const count = currentWorkbook?.days.find(sheet => sheet.day === day)?.records;
    const label = formatMonthDay(`${day}T00:00:00Z`, "UTC", "short");
    return { value: day, label: count === undefined ? label : `${label} (${count} retained ${count === 1 ? "run" : "runs"})` };
  });
  const sheet = query.from === query.to && days.includes(query.from) ? query.from : "";
  return { sheet, sheets };
}
