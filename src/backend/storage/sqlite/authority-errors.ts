import { z } from "zod";
import { RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { ParkedWriteAuditMismatchError } from "../../../rules/write-safety/parked-resolution.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import { bindErrorOrigin } from "../../../models/failures/error-origins.js";
import { isNativeRecordIntegrityFailure } from "./native-record-row.js";
import { TimelineRecordError } from "./timeline-repository.js";

export class AuthoritySchemaVersionError extends Error {
  readonly code = "authority-schema-mismatch";
  constructor(readonly schemaVersion: number) {
    super(`authority schema ${schemaVersion} does not match supported ${CURRENT_AUTHORITY_SCHEMA_VERSION}`);
    this.name = "AuthoritySchemaVersionError";
  }
}
bindErrorOrigin(AuthoritySchemaVersionError, error => error.schemaVersion > CURRENT_AUTHORITY_SCHEMA_VERSION ? "profile-newer" : "unknown-error");

export class AuthorityFormatUnsupportedError extends CatalogedError<"STORAGE_PROFILE_NEWER_VERSION" | "STORAGE_PROFILE_FORMAT_UNSUPPORTED"> {
  constructor(code: "STORAGE_PROFILE_NEWER_VERSION" | "STORAGE_PROFILE_FORMAT_UNSUPPORTED", options?: ErrorOptions) {
    super(code, { disposition: "failed", retryable: false, wireText: "catalog" }, undefined, options);
    this.name = "AuthorityFormatUnsupportedError";
  }
}
bindErrorOrigin(AuthorityFormatUnsupportedError, error => error.code === "STORAGE_PROFILE_NEWER_VERSION" ? "profile-newer" : "profile-format-unsupported");

export class AuthorityWriterBusyError extends CatalogedError<"DATABASE_WRITER_UNAVAILABLE"> {
  constructor(options: ErrorOptions) {
    super("DATABASE_WRITER_UNAVAILABLE", { disposition: "unavailable", retryable: true, wireText: "catalog" }, "authority-writer-busy: database is locked", options);
    this.name = "AuthorityWriterBusyError";
  }
}

export class DashboardReadModelError extends CatalogedError<"DASHBOARD_READ_MODEL_UNAVAILABLE"> {
  constructor(cause?: unknown) {
    super("DASHBOARD_READ_MODEL_UNAVAILABLE", { disposition: "unavailable", retryable: true, wireText: "catalog" }, undefined, { cause });
    this.name = "DashboardReadModelError";
  }
}

export class AuthoritySnapshotChangedError extends CatalogedError<"STORAGE_SNAPSHOT_CHANGED"> {
  constructor() {
    super("STORAGE_SNAPSHOT_CHANGED", { disposition: "unavailable", retryable: true, wireText: "catalog" }, "isolated-history-snapshot-changed");
    this.name = "AuthoritySnapshotChangedError";
  }
}

const integrityFailures = new WeakSet<Error>();

export function authorityIntegrityError(message: string): Error {
  const error = new Error(message);
  integrityFailures.add(error);
  return error;
}

export type StartupFailureClassification = Readonly<{ kind: "damaged" }> | Readonly<{ kind: "missing-run-search-projection" }>
  | Readonly<{ kind: "version-skew"; error: AuthorityFormatUnsupportedError }> | Readonly<{ kind: "intact" | "missing" }>;

export function isSqliteDamage(error: unknown): boolean {
  for (const value of [error, error instanceof Error ? error.cause : undefined]) {
    if (value instanceof Error && "errcode" in value && (value.errcode === 11 || value.errcode === 26)) return true;
  }
  return false;
}

export function isAuthorityInspectionIntegrityFailure(error: unknown): boolean {
  return error instanceof Error && !(error instanceof AggregateError) && (integrityFailures.has(error) || isSqliteDamage(error));
}

const importedIntegrityFailures = new Set([
  "run row is missing whole-record JSON",
  "run lifecycle JSON must contain exactly the non-envelope record",
  "run row columns do not match the native schema",
  "run-current-settlement-ambiguous",
  "run-settlement-context-mismatch",
  "command-row-identity-mismatch",
  "command-row-outcome-mismatch",
  "command-row-outcome-missing",
  "command-audit-settlement-mismatch",
  "run-lifecycle-request-binding-mismatch",
  "run-lifecycle-request-fence-mismatch",
  "deleted-run-tally-duplicate",
  "timeline-record-invalid",
  "timeline-event-column-mismatch",
  "assistant-conversation-expiry-invalid",
  "assistant-attachment-bytes-invalid",
  "assistant-preference-audit-invalid",
  "assistant-preference-current-missing-with-history",
  "assistant-preference-current-divergent",
  "imported-artifact-row-identity-mismatch",
  "generated artifact mirrored columns disagree with its strict record JSON",
  "extracted-artifact-row-identity-mismatch",
  "settings-current-command-audit-binding-mismatch",
  "settings-current-missing-with-history",
  "settings-row-identity-mismatch",
  "settings-initialization-command-missing",
  "settings-initialization-audit-missing",
  "settings-initialization-binding-mismatch",
  "settings-current-command-audit-missing",
  "settings-snapshot-missing",
  "settings-snapshot-binding-mismatch",
  "settings-snapshot-preferences-mismatch",
  "unconfirmed-write-publication-forbidden",
  "confirmed-write-publication-intent-mismatch",
  "confirmed-write-publication-proof-mismatch",
  "notification-publication-owner-mismatch",
  "notification-publication-identity-mismatch",
  "notification-publication-source-conflict",
  "notification-health-identity-mismatch",
  "run-search-actor-source-invalid",
  "run-search-actor-source-duplicate",
  "run-search-actor-ambiguous",
  "run-search-declaration-identity-mismatch",
  "run-search-build-prefix-invalid",
  "run-search-source-coverage-invalid",
  "run-search-source-metadata-invalid",
  "run-search-index-corrupt",
  "run-search-retained-actor-source-mismatch",
  "run-search-retained-actor-source-missing",
  "run-search-subject-invalid",
]);

function importedReaderFoundInvalidData(error: Error): boolean {
  const { message } = error;
  return importedIntegrityFailures.has(message)
    || (error instanceof TimelineRecordError && message.startsWith("timeline-record-invalid:"))
    || /^run row [a-z_]+ does not match its whole-record JSON$/u.test(message)
    || /^deleted-run-row-[a-z_]+-mismatch$/u.test(message);
}

function storedDataFailedValidation(error: unknown): boolean {
  const seen = new Set<Error>();
  let confirmed = false;
  for (let failure = error; failure instanceof Error && !seen.has(failure); failure = failure.cause) {
    if (failure instanceof AggregateError) return false;
    if ("errcode" in failure) return isSqliteDamage(failure);
    if ("code" in failure && typeof failure.code === "string") {
      if (/^(?:ERR_|E[A-Z0-9]+$)/u.test(failure.code)) return false;
      if (failure.code === "WORKBOOK_STORAGE_CORRUPT") confirmed = true;
    }
    if (integrityFailures.has(failure) || isNativeRecordIntegrityFailure(failure) || failure instanceof z.ZodError || failure instanceof SyntaxError
      || importedReaderFoundInvalidData(failure)) confirmed = true;
    seen.add(failure);
  }
  return confirmed;
}

export function inspectStoredData<T>(inspect: () => T): T {
  try { return inspect(); }
  catch (error) {
    if (error instanceof Error && storedDataFailedValidation(error)) integrityFailures.add(error);
    throw error;
  }
}

export function isStoredRecordIntegrityFailure(error: unknown): error is Error {
  return error instanceof Error && !isSqliteDamage(error) && storedDataFailedValidation(error);
}

export class CredentialContextRequiredError extends CatalogedError<"CREDENTIAL_CONTEXT_REQUIRED"> {
  constructor() {
    super("CREDENTIAL_CONTEXT_REQUIRED", { disposition: "failed", retryable: false, wireText: "catalog" });
    this.name = "CredentialContextRequiredError";
  }
}

const storedRunFailures = new WeakMap<Error, { runId: string; workflow?: string }>();
const unreadableWriteRuns = new WeakMap<Error, string>();
const FailedReadBackAuditSchema = z.object({ request: z.object({ type: z.literal("fail-read-back"), target: z.object({ runId: RunIdSchema }) }) });

export function markStoredRunFailure(error: Error, table: string, row: Record<string, unknown>): Error {
  if (table === "command_audits" && error.cause instanceof ParkedWriteAuditMismatchError && typeof row.payload_json === "string") {
    const audit = FailedReadBackAuditSchema.safeParse(JSON.parse(row.payload_json));
    if (audit.success) unreadableWriteRuns.set(error, audit.data.request.target.runId);
    return error;
  }
  const runId = RunIdSchema.safeParse(table === "runs" ? row.id : row.run_id);
  const workflow = WorkflowIdSchema.safeParse(row.workflow);
  if (runId.success) storedRunFailures.set(error, { runId: runId.data, ...(workflow.success ? { workflow: workflow.data } : {}) });
  return error;
}

function resolveStoredRunWorkflow(detail: { runId: string; workflow?: string }, workflowOf: (runId: string) => string | undefined) {
  try {
    const workflow = workflowOf(detail.runId);
    return workflow === undefined ? detail : { ...detail, workflow };
  } catch {
    return detail;
  }
}

export function unreadableWriteRun(error: unknown): string | undefined {
  const pending = new Set<unknown>([error]);
  for (const cause of pending) {
    if (!(cause instanceof Error)) continue;
    const runId = unreadableWriteRuns.get(cause);
    if (runId !== undefined) return runId;
    pending.add(cause.cause);
    if (!(cause instanceof AggregateError)) continue;
    for (const member of cause.errors as readonly unknown[]) pending.add(member);
  }
  return undefined;
}

export function storedRunFailure(error: unknown, workflowOf?: (runId: string) => string | undefined) {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    const detail = storedRunFailures.get(error);
    if (detail !== undefined) return detail.workflow === undefined && workflowOf !== undefined ? resolveStoredRunWorkflow(detail, workflowOf) : detail;
    seen.add(error);
    error = error.cause;
  }
  return undefined;
}

export function namedRead<T>(daily: boolean, id: unknown, workflow: unknown, read: () => T): T {
  try { return read(); }
  catch (error) {
    if (!daily || storedRunFailure(error) !== undefined) throw error;
    const named = markStoredRunFailure(new Error("daily-records-run-unreadable", { cause: error }), "runs", { id, workflow });
    throw storedRunFailures.has(named) ? named : error;
  }
}

export function markedRunRead<T>(run: { runId: string; workflow: string } | undefined, read: () => T): T {
  try { return read(); }
  catch (error) {
    if (run !== undefined && error instanceof Error && storedRunFailure(error) === undefined) {
      markStoredRunFailure(error, "runs", { id: run.runId, workflow: run.workflow });
    }
    throw error;
  }
}
