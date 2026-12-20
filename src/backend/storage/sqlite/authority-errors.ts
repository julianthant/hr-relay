import type { RunRecord } from "../../../models/run/record.js";
import { z } from "zod";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import { bindErrorOrigin } from "../../../models/failures/error-origins.js";
import { isNativeRecordIntegrityFailure } from "./native-record-row.js";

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

export class RunUnreadableError extends CatalogedError<"RUN_UNREADABLE"> {
  static readonly #identities = new WeakSet<RunRecord>();
  readonly #queueRecord: RunRecord | undefined;

  constructor(record?: RunRecord) {
    super("RUN_UNREADABLE", { disposition: "refused", retryable: false, wireText: "catalog" });
    this.#queueRecord = record;
    this.name = "RunUnreadableError";
  }

  static isUnreadableIdentity(run: RunRecord): boolean {
    return RunUnreadableError.#identities.has(run);
  }

  queueRecord(runId: string): RunRecord {
    const run = this.#queueRecord;
    if (!run || run.envelope.runId !== runId || run.lifecycle.state !== "terminal" || run.envelope.parent !== undefined) throw this;
    RunUnreadableError.#identities.add(run);
    return run;
  }
}

function refusedIdentity(refusal: RunUnreadableError, runId: string, keyed: () => unknown): RunRecord {
  try { return refusal.queueRecord(runId); }
  catch (error) { if (error !== refusal) throw error; }
  try { keyed(); }
  catch (error) {
    if (error instanceof RunUnreadableError) return error.queueRecord(runId);
    throw error;
  }
  throw refusal;
}

export function readConfinedRun<Result>(input: Readonly<{ runId: string; read: () => Result; keyed: () => unknown;
  identity: (run: RunRecord) => Result }>): Result {
  try { return input.read(); }
  catch (error) {
    if (!(error instanceof RunUnreadableError)) throw error;
    return input.identity(refusedIdentity(error, input.runId, input.keyed));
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
  | Readonly<{ kind: "version-skew"; error: AuthorityFormatUnsupportedError }> | Readonly<{ kind: "intact" | "missing" | "confined-run" }>;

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

function importedReaderFoundInvalidData(message: string): boolean {
  return importedIntegrityFailures.has(message)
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
      || importedReaderFoundInvalidData(failure.message)) confirmed = true;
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

export class CredentialContextRequiredError extends CatalogedError<"CREDENTIAL_CONTEXT_REQUIRED"> {
  constructor() {
    super("CREDENTIAL_CONTEXT_REQUIRED", { disposition: "failed", retryable: false, wireText: "catalog" });
    this.name = "CredentialContextRequiredError";
  }
}
