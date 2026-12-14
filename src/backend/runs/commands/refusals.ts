import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import { bindErrorOrigin } from "../../../models/failures/error-origins.js";

export class SampleRunRefusedError extends CatalogedError<"SAMPLE_RUN_REFUSED"> {
  constructor() {
    super("SAMPLE_RUN_REFUSED");
    this.name = "SampleRunRefusedError";
  }
}

export class LogDisplayRefusedError extends CatalogedError<"RUN_LOG_DISPLAY_VALUE_UNMAPPED"> {
  constructor() {
    super("RUN_LOG_DISPLAY_VALUE_UNMAPPED");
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
    super("LOGS_IDENTITY_REFUSED", message, options);
    this.name = "LogIdentityRefusedError";
  }
}

export class DashboardSnapshotOvertakenError extends CatalogedError<"DASHBOARD_SNAPSHOT_OVERTAKEN"> {
  constructor() {
    super("DASHBOARD_SNAPSHOT_OVERTAKEN", "dashboard-snapshot-overtaken");
    this.name = "DashboardSnapshotOvertakenError";
  }
}

export class DashboardReadFailedError extends CatalogedError<"DASHBOARD_READ_FAILED"> {
  constructor(cause: unknown) {
    super("DASHBOARD_READ_FAILED", "dashboard-read-failed", { cause });
    this.name = "DashboardReadFailedError";
  }
}
bindErrorOrigin(DashboardReadFailedError, "dashboard-read-failed");
