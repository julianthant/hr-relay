import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import { bindErrorOrigin } from "../../../models/failures/error-origins.js";

export class SampleRunRefusedError extends CatalogedError<"SAMPLE_RUN_REFUSED"> {
  constructor() {
    super("SAMPLE_RUN_REFUSED", { disposition: "refused", retryable: false, wireText: "message" });
    this.name = "SampleRunRefusedError";
  }
}

export class LogDisplayRefusedError extends CatalogedError<"RUN_LOG_DISPLAY_VALUE_UNMAPPED"> {
  constructor() {
    super("RUN_LOG_DISPLAY_VALUE_UNMAPPED", { disposition: "refused", retryable: false, wireText: "catalog" });
    this.name = "LogDisplayRefusedError";
  }
}

export class TargetNotFoundError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TargetNotFoundError";
  }
}

export class SectionUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SectionUnavailableError";
  }
}

export class RequestIdentityRefusedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RequestIdentityRefusedError";
  }
}

export class ProjectionDegradedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProjectionDegradedError";
  }
}

export class DiagnosticBundleCorruptError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DiagnosticBundleCorruptError";
  }
}

export class DiagnosticBundleBytesMissingError extends DiagnosticBundleCorruptError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DiagnosticBundleBytesMissingError";
  }
}

export class LogIdentityRefusedError extends CatalogedError<"LOGS_IDENTITY_REFUSED"> {
  constructor(message: string, options?: ErrorOptions) {
    super("LOGS_IDENTITY_REFUSED", { disposition: "refused", retryable: false, wireText: "catalog" }, message, options);
    this.name = "LogIdentityRefusedError";
  }
}

export class DashboardSnapshotOvertakenError extends CatalogedError<"DASHBOARD_SNAPSHOT_OVERTAKEN"> {
  constructor() {
    super("DASHBOARD_SNAPSHOT_OVERTAKEN", { disposition: "unavailable", retryable: true, wireText: "catalog" }, "dashboard-snapshot-overtaken");
    this.name = "DashboardSnapshotOvertakenError";
  }
}

export class DashboardReadFailedError extends CatalogedError<"DASHBOARD_READ_FAILED"> {
  constructor(cause: unknown) {
    super("DASHBOARD_READ_FAILED", { disposition: "failed", retryable: false, wireText: "catalog" }, "dashboard-read-failed", { cause });
    this.name = "DashboardReadFailedError";
  }
}

export class DailyRecordsRunUnreadableError extends CatalogedError<"DAILY_RECORDS_RUN_UNREADABLE"> {
  constructor(detail: { runId: string; workflow?: string } | { message: string }, cause: unknown) {
    super("DAILY_RECORDS_RUN_UNREADABLE", { disposition: "failed", retryable: false, wireText: "message" },
      "message" in detail ? detail.message : `Daily records could not read run ${detail.runId}${detail.workflow === undefined ? "" : ` (${detail.workflow})`}. Open that run's Logs.`,
      { cause });
    this.name = "DailyRecordsRunUnreadableError";
  }
}
bindErrorOrigin(DashboardReadFailedError, "dashboard-read-failed");
