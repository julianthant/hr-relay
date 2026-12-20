import { z } from "zod";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { bindErrorOrigin } from "../../models/failures/error-origins.js";
import type { ProfileBusyCounts } from "../../models/profiles/public-profile.js";

export const WIRE_ERROR_BODY = z.strictObject({
  state: z.literal("error"),
  code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
});

export type DashboardClientErrorKind = "network" | "http" | "schema" | "protocol";

export class DashboardReportDeliveryError extends Error {
  readonly code = "DASHBOARD_ERROR_REPORT_UNAVAILABLE";
  constructor() {
    super(ERROR_CATALOG.DASHBOARD_ERROR_REPORT_UNAVAILABLE.text);
    this.name = "DashboardReportDeliveryError";
  }
}

const reportedErrors = new WeakSet<Error>();
export function markDashboardErrorReported(error: unknown): void {
  if (error instanceof Error) reportedErrors.add(error);
}
export function dashboardErrorReported(error: unknown): boolean {
  return error instanceof Error && (reportedErrors.has(error) || error.cause instanceof Error && reportedErrors.has(error.cause));
}

const cancelledRequests = new WeakSet<Error>();
export function markDashboardRequestCancelled(error: unknown): void {
  if (error instanceof Error) cancelledRequests.add(error);
}
export function dashboardRequestCancelled(error: unknown): boolean {
  return error instanceof Error && (cancelledRequests.has(error) || error.cause instanceof Error && cancelledRequests.has(error.cause));
}

export class DashboardClientError extends Error {
  readonly kind: DashboardClientErrorKind;
  readonly status?: number;
  readonly code?: string;
  readonly retryable: boolean;
  readonly busyCounts?: ProfileBusyCounts;

  constructor(input: Readonly<{
    kind: DashboardClientErrorKind;
    message: string;
    status?: number;
    code?: string;
    retryable?: boolean;
    cause?: unknown;
    busyCounts?: ProfileBusyCounts | undefined;
  }>) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = "DashboardClientError";
    this.kind = input.kind;
    if (input.status !== undefined) this.status = input.status;
    if (input.code !== undefined) this.code = input.code;
    this.retryable = input.retryable ?? false;
    if (input.busyCounts !== undefined) this.busyCounts = input.busyCounts;
  }
}
bindErrorOrigin(DashboardClientError, error => error.kind === "http" ? { key: "client-http", code: error.code }
  : error.kind === "network" ? "client-network" : "client-schema");

export function httpError(status: number, body: unknown): DashboardClientError {
  const parsed = WIRE_ERROR_BODY.safeParse(body);
  if (parsed.success) {
    return new DashboardClientError({
      kind: "http",
      status,
      code: parsed.data.code,
      message: parsed.data.message,
      retryable: parsed.data.retryable,
    });
  }
  return new DashboardClientError({
    kind: "http",
    status,
    message: ERROR_CATALOG.DASHBOARD_REPLY_UNREADABLE.text,
  });
}

export function schemaError(context: string, cause: unknown): DashboardClientError {
  return new DashboardClientError({
    kind: "schema",
    message: `${context}: response failed its wire schema: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });
}

export function networkError(context: string, cause: unknown): DashboardClientError {
  return new DashboardClientError({
    kind: "network",
    message: `${context}: ${cause instanceof Error ? cause.message : String(cause)}`,
    retryable: true,
    cause,
  });
}

export function protocolError(message: string): DashboardClientError {
  return new DashboardClientError({ kind: "protocol", message });
}
