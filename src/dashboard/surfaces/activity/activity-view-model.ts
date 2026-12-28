import { useCallback, useRef, useState, type RefObject } from "react";
import { formatDuration } from "../../lib/date-format.js";
import { useDisplacedFocus, useReportRetryFocus, useRetryLoading } from "../shared/report-retry-focus-model.js";
import type { ActivityVolume } from "../../../models/dashboard/activity.js";
import type { ActivityDateRange } from "./activity-model.js";
import type { AnalyticsData } from "./analytics-model.js";
import type { ActivityRunRecord } from './activity-drilldown-model.js';

export interface ActivityWorkflow {
  readonly id: string;
  readonly label: string;
  readonly version?: string;
  readonly completed: number;
  readonly outstanding: number;
  readonly failed: number;
  readonly total: number;
  readonly successfulTiming: SuccessfulRunTiming;
}

export interface SuccessfulRunTiming {
  readonly totalSeconds: number | null;
  readonly measured: number;
  readonly unmeasured: number;
}

export interface ActivitySummary {
  readonly runs?: readonly ActivityRunRecord[];
  readonly range: ActivityDateRange;
  readonly timeZone: string;
  readonly total: number;
  readonly completed: number;
  readonly outstanding: number;
  readonly running: number;
  readonly waiting: number;
  readonly failed: number;
  readonly terminal: number;
  readonly duration: { readonly medianSeconds: number | null; readonly longestSeconds: number | null; readonly totalSeconds: number | null; readonly measured: number; readonly unmeasured: number };
  readonly failures: readonly { readonly label: string; readonly runs: number }[] | null;
  readonly evidence: { readonly verified: number | null; readonly unread: number | null };
  readonly workflows: readonly ActivityWorkflow[];
  readonly durationWorkflows?: readonly ActivityWorkflow[];
  readonly transactions: readonly { readonly id: string; readonly label: string; readonly count: number; readonly environment: "production" | "test" }[];
  readonly volume?: ActivityVolume;
  readonly analytics: AnalyticsData;
}

export type ActivityViewState =
  | { readonly state: "loaded"; readonly report: ActivitySummary; readonly populationRefusal?: string }
  | { readonly state: "loading" }
  | { readonly state: "unavailable"; readonly reason: string };

export function useActivityPopulationFocus(scope: string, { loaded, showRuns, owner, reading, refusal, onRetry, recovery }: {
  recovery?: RefObject<HTMLElement | null>; loaded: object | undefined; showRuns: boolean; owner?: object; reading: boolean; refusal?: string; onRetry?: () => void;
}) {
  const { retrying, start } = useRetryLoading({ scope, owner, result: loaded, waiting: reading });
  const settledWithoutRetry = loaded !== undefined && (showRuns || (!reading && refusal === undefined));
  const focus = useReportRetryFocus(scope, settledWithoutRetry, onRetry && (() => {
    start();
    onRetry();
  }), { owner, reading });
  const report = useDisplacedFocus();
  const { identity } = focus;
  const removed = useRef<{ identity: typeof identity; toolbar: HTMLDivElement; active: Element }>(undefined);
  const menu = useRef<HTMLDivElement>(null);
  const row = useCallback((toolbar: HTMLDivElement | null) => {
    if (!toolbar) return;
    return () => {
      const active = document.activeElement;
      if (active && (toolbar.contains(active) || menu.current?.contains(active))) {
        removed.current = { identity, toolbar, active };
      }
    };
  }, [identity]);
  const attachRegion = (node: HTMLElement | null) => {
    focus.attachRegion(node);
    if (!node) return;
    const loss = removed.current;
    removed.current = undefined;
    if (showRuns && loss?.identity === identity && !loss.toolbar.isConnected && !loss.active.isConnected
      && document.activeElement === document.body) node.focus({ preventScroll: true });
    report.recover(recovery?.current ?? node, refusal !== undefined);
  };
  return { focus: { ...focus, attachRegion, attachReport: report.attach, retrying: focus.joining || retrying }, toolbarFocus: { row, menu } };
}

export const activityDuration = (seconds: number | null): string => seconds === null ? "Unavailable" : formatDuration(seconds);

export function activityCompletionRate(completed: number, terminal: number): string {
  return terminal === 0 ? "No finished runs" : `${Math.round(completed / terminal * 100)}%`;
}

export function activityFailureRate(failed: number, terminal: number): string {
  return terminal === 0 ? "No terminal runs" : `${failed} of ${terminal} terminal runs · ${Math.round(failed / terminal * 100)}%`;
}

export type CsvExport = Readonly<{ disabled: boolean; exporting: boolean; error?: string; exportCsv: () => Promise<void> }>;

export function useCsvExport(data: ActivityViewState, onExport: ((format: "csv" | "xlsx") => void | Promise<void>) | undefined): CsvExport {
  const [exporting, setExporting] = useState<object>();
  const [exportError, setExportError] = useState<{ report: ActivityViewState; reason: string }>();
  const latest = useRef({ data, onExport });
  latest.current = { data, onExport };
  const requestRef = useRef<object | undefined>(undefined);
  const exportCsv = async () => {
    if (!onExport || data.state !== "loaded" || latest.current.onExport !== onExport
      || latest.current.data !== data || requestRef.current) return;
    const report = data;
    const request = {};
    requestRef.current = request;
    setExporting(request);
    setExportError(undefined);
    try {
      await onExport("csv");
    } catch {
      if (requestRef.current === request && latest.current.data === report) {
        setExportError({ report, reason: "Could not export report" });
      }
    } finally {
      if (requestRef.current === request) {
        requestRef.current = undefined;
        setExporting(undefined);
      }
    }
  };
  return { disabled: !onExport || !!exporting, exporting: !!exporting, error: exportError?.report === data ? exportError.reason : undefined, exportCsv };
}
