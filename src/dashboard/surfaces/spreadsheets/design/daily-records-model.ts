import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { DailyRecordsQuerySchema, type DailyRecord, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { sameDailyRecordsSelection } from "../../../client/index.js";
import { useDashboardClient, useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { runDisplayId } from "../../shared/status/run-display-model.js";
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

export function usePagedRecords(section: RefObject<HTMLElement | null>): DailyRecordsViewModel {
  const model = useDailyRecords();
  const turned = useRef<number>(undefined);
  const { query: { offset }, snapshot: { loading } } = model;
  useLayoutEffect(() => {
    if (loading || turned.current === undefined) return;
    if (turned.current === offset) section.current?.scrollIntoView({ block: "start", behavior: "instant" });
    turned.current = undefined;
  }, [loading, offset, section]);
  const page = (target: number) => {
    turned.current = target;
    model.page(target);
  };
  return { ...model, page };
}

export function useSidewaysScroll() {
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [scrolls, setScrolls] = useState(false);
  useLayoutEffect(() => {
    const table = frame?.querySelector("table");
    if (!frame || !table) return;
    const measure = () => setScrolls(table.offsetWidth > frame.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    observer.observe(table);
    return () => observer.disconnect();
  }, [frame]);
  return { scrolls, setFrame };
}

export function useUnreadableRun({ runId, workflow: id }: Extract<NonNullable<Snapshot["failure"]>, { kind: "unreadable" }>, metadata: DailyRecordsWire | undefined) {
  const workflow = useDashboardCommandBinding()?.authority.epoch.bootstrap.workflows.find(candidate => candidate.id === id);
  const served = metadata?.workflows.find(candidate => candidate.workflowId === id)?.label;
  return { run: runDisplayId(runId, workflow?.code ?? ""), label: workflow?.label ?? (served === UNAVAILABLE_WORKFLOW_LABEL ? undefined : served) };
}

export function recordIdentityLabel({ person, identityRestricted, unavailableReason }: DailyRecord): string {
  if (identityRestricted) return "Identity restricted";
  if (unavailableReason === "older-evidence-format") return "Not identified, older evidence";
  if (unavailableReason === "identity-not-verified") return "Identity not verified";
  if (!person) return "Unidentified";
  return person.label ?? "Identified, name unavailable";
}

export function recordJobLabel({ job, identityRestricted }: DailyRecord): string {
  if (!job || identityRestricted) return "Unavailable";
  const kind = job.kind === "position-number" ? "Position" : "Employment record";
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
