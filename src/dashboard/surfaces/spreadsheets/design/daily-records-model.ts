import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type RefObject } from "react";
import { DailyRecordsQuerySchema, type DailyRecord, type DailyRecordsWire } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { sameDailyRecordsSelection } from "../../../client/index.js";
import { useDashboardClient, useDashboardCommandBinding, useDashboardReadOnlyReason } from "../../../state/client-context-model.js";
import { runDisplayId } from "../../shared/status/run-display-model.js";
import { createRecordsRead, type Snapshot } from "./daily-records-read.js";
import { useRecordsQuery } from "./daily-records-selection.js";
import { useRecordsToday } from "./daily-records-today.js";

function useServedRecords(storeOwner: object, search: string | undefined, value: DailyRecordsWire | undefined) {
  const served = useRef<{ storeOwner: object; shownSearch: string | undefined; metadata: DailyRecordsWire }>(undefined);
  if (served.current?.storeOwner !== storeOwner) served.current = undefined;
  if (value) served.current = { storeOwner, shownSearch: search, metadata: value };
  return { metadata: served.current?.metadata, shownSearch: served.current?.shownSearch };
}

export function useDailyRecords(section: RefObject<HTMLElement | null>) {
  const client = useDashboardClient();
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const readOnly = useDashboardReadOnlyReason();
  const { query, today: clockDay, opened, change, page: setPage, saveDefault, searchField } = useRecordsQuery(client);
  const parsed = DailyRecordsQuerySchema.safeParse(query);
  const owner = useMemo(() => ({ client, authority, readOnly }), [client, authority, readOnly]);
  const valid = parsed.success;
  const onSettled = useRef<(result: Snapshot) => void>(undefined);
  const store = useMemo(() => createRecordsRead(owner, valid ? query : undefined, result => onSettled.current?.(result)),
    [owner, query, valid]);
  const subscribe = useCallback((listener: () => void) => {
    saveDefault();
    return store.subscribe(listener);
  }, [saveDefault, store]);
  const snapshot = useSyncExternalStore(subscribe, store.snapshot, store.snapshot);
  const { metadata, shownSearch } = useServedRecords(owner, query.search, snapshot.value);
  const searching = shownSearch !== query.search;
  const { today, settled, showToday, forget } = useRecordsToday({
    clockDay, served: metadata, opened, query, select: day => change({ month: day.slice(0, 7), from: day, to: day }),
  });
  const turned = useRef<number>(undefined);
  onSettled.current = result => {
    if (turned.current !== undefined && turned.current === query.offset) section.current?.scrollIntoView({ block: "start", behavior: "instant" });
    turned.current = undefined;
    settled(result);
  };
  const page = (offset: number) => {
    if (!snapshot.loading && !snapshot.failure && snapshot.exportFailure?.kind !== "stale" && snapshot.value) {
      turned.current = offset;
      setPage(offset, snapshot.value.selectionDigest);
    }
  };
  const retained = metadata && metadata.month === query.month && (searching || metadata.selectionDigest === query.selectionDigest)
    && sameDailyRecordsSelection(metadata.selection, query);
  const shown = valid && retained && snapshot.loading && !snapshot.retrying && !snapshot.value ? { ...snapshot, value: metadata } : snapshot;
  const presentation: Snapshot = shown.loading && shown.value?.rows.length === 0 ? { loading: true } : shown;
  const retry = () => {
    if (query.selectionDigest !== undefined) change({});
    else store.read();
  };
  const edit = (patch: Parameters<typeof change>[0]) => {
    forget();
    change(patch);
  };
  return {
    query, searchField, shownSearch, searching, today, valid, snapshot: presentation, metadata, change: edit, page, retry,
    showToday: () => showToday(store.read), download: store.download, readOnly,
  };
}

export type DailyRecordsViewModel = ReturnType<typeof useDailyRecords>;

export function useSidewaysScroll() {
  const [scrolls, setScrolls] = useState(false);
  const frame = useCallback((element: HTMLDivElement | null) => {
    const table = element?.querySelector("table");
    if (!element || !table) return undefined;
    const measure = () => setScrolls(table.offsetWidth > element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(table);
    return () => observer.disconnect();
  }, []);
  return { scrolls, frame };
}

export function focusTurnedMonth({ target, detail }: MouseEvent) {
  const arrow = detail > 0 && target instanceof Element ? target.closest('[data-slot="calendar-nav-button"]') : null;
  const grid = arrow?.closest(".ds-calendar")?.querySelector('[role="grid"]');
  if (!grid) return;
  const observer = new MutationObserver(() => {
    observer.disconnect();
    if (document.activeElement === arrow) grid.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  });
  observer.observe(grid, { attributeFilter: ["aria-label"] });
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

export function recordJobLabel({ job, identityRestricted }: DailyRecord): string | undefined {
  if (!job || identityRestricted) return undefined;
  const kind = job.kind === "position-number" ? "Position" : "Employment record";
  return `${kind} ${job.number}`;
}
