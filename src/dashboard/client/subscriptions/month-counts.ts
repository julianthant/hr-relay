import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import type { DashboardStreamEnvelope } from "../../../models/dashboard/subscription.js";

export type MonthCountsState = "pending" | "ready" | "unavailable";

export const DEFER_MONTH_COUNTS_QUERY = "&deferMonthCounts=true";

type MonthCountResult = NonNullable<Extract<DashboardStreamEnvelope, { type: "change" }>["monthCountResult"]>;

export function snapshotMonthCounts(envelope: Extract<DashboardStreamEnvelope, { type: "snapshot" }>): MonthCountsState {
  return envelope.monthCountsPending === true ? "pending" : "ready";
}

export function applyMonthCountResult(day: DashboardDayWire, result: MonthCountResult): { readonly day: DashboardDayWire; readonly state: MonthCountsState } {
  return result.state === "available" ? { day: { ...day, monthCounts: result.value }, state: "ready" } : { day, state: "unavailable" };
}
