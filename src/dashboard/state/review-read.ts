import type { ReviewPage } from "../../models/dashboard/run-detail.js";
import { DashboardClientError, type DashboardClient } from "../client/index.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";

const OTHER_RUN = "RUN_REVIEW_IDENTITY_MISMATCH: the review belongs to another run";

export function reviewRefusal(cause: unknown): string | undefined {
  if (cause instanceof DashboardClientError && cause.code === "TARGET_NOT_FOUND") return "This run no longer exists.";
  return cause instanceof Error && cause.message === OTHER_RUN ? "This run has no review to show." : undefined;
}

const reopenPages = new WeakMap<DashboardClient, Map<string, ReviewPage>>();

const reopenKey = (selection: LogSelection): string => `${selection.row.runId}@${String(selection.row.rowRevision)}`;

export const rememberedReview = (client: DashboardClient, selection: LogSelection): ReviewPage | undefined =>
  reopenPages.get(client)?.get(reopenKey(selection));

export function rememberReview(client: DashboardClient, selection: LogSelection, page: ReviewPage): void {
  const pages = reopenPages.get(client) ?? new Map<string, ReviewPage>();
  pages.delete(reopenKey(selection));
  pages.set(reopenKey(selection), page);
  if (pages.size > 8) pages.delete(pages.keys().next().value as string);
  reopenPages.set(client, pages);
}

export async function readRunReview(client: Pick<DashboardClient, "runDetail" | "runSection">, selection: LogSelection, signal: AbortSignal, hostedRunIds: readonly string[] = []): Promise<ReviewPage> {
  const { row } = selection;
  const [detail, section] = await Promise.all([client.runDetail(row.runId, signal), client.runSection(row.runId, "review", { signal, hostedRunIds })]);
  if (detail.runId !== row.runId || detail.header.workflowId !== row.workflowId || detail.header.traceId !== row.traceId
    || detail.header.attempt !== row.attempt || detail.rowRevision !== row.rowRevision || !detail.availableSections.includes("review")) {
    throw new Error("RUN_REVIEW_IDENTITY_MISMATCH");
  }
  signal.throwIfAborted();
  if (section.section !== "review" || section.payload.runId !== row.runId && !hostedRunIds.includes(section.payload.runId)) throw new Error(OTHER_RUN);
  return section.payload;
}
