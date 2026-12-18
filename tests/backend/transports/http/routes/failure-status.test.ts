import { StartupCrashRecoveryRefusedError } from "../../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../../../src/models/failures/error-catalog.js";

import assert from "node:assert/strict";
import { AuthoritySnapshotChangedError, RunUnreadableError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { CanonicalCredentialError, CredentialMaintenanceHold } from "../../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { describe,it } from "vitest";
import { z } from "zod";
import {
  LogIdentityRefusedError, LogDisplayRefusedError, SampleRunRefusedError,
  DashboardReadFailedError, DashboardSnapshotOvertakenError,
  DiagnosticBundleBytesMissingError, DiagnosticBundleCorruptError,
  ProjectionDegradedError, SectionUnavailableError, TargetNotFoundError,
} from "../../../../../src/backend/runs/commands/refusals.js";
import { ProtectedSubjectDisplayRefusedError } from "../../../../../src/backend/runs/start/protected-input.js";
import { StartStepOmissionRefusedError } from "../../../../../src/backend/runs/start/step-selection.js";
import { CommandIdReusedError } from "../../../../../src/rules/commands/commands.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { PreflightRunnerTimeoutError, requiredPreflightChecks } from "../../../../../src/models/preflight/preflight.js";
import { PreflightCheckIdSchema, type PreflightCheckId } from "../../../../../src/models/preflight/preflight-contract.js";
import { PREFLIGHT_CHECKS } from "../../../../../src/models/runtime/runtime-dependencies.js";
import { createPreflightAdmission, PreflightAdmissionRefusal, PreflightAdmissionScopeSchema, PreflightObservationChangedError } from "../../../../../src/rules/preflight/preflight-admission.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { CommandBrowserError, CommandBrowserClosureError } from "../../../../../src/backend/runtime/browser/command-browser.js";
import { SharePointDownloadError } from "../../../../../src/backend/systems/sharepoint/driver/interpreter.js";
import { BrowserLoginError } from "../../../../../src/backend/systems/browser-shared/login-contract.js";
import { WorkbookLibraryError } from "../../../../../src/backend/workbooks/workbook-library-error.js";
import { CatalogedAggregateError, CatalogedError } from "../../../../../src/models/failures/cataloged-error.js";
import { AssistantAuthorizationError } from "../../../../../src/backend/assistant/authorization.js";
import { OcrReviewRefusedError } from "../../../../../src/backend/processing/ocr/review-authority.js";
import { OcrSourceRefusedError } from "../../../../../src/backend/runs/commands/ocr-source-service.js";
import { ProfileRuntimeStartFailedError, ProfileSessionRefusedError } from "../../../../../src/backend/profiles/profile-errors.js";
import { ProfileBrowserRootRefusalError } from "../../../../../src/backend/storage/admission/admission-identity.js";
import { ReadLaneRestartedError, ReadSupersededError } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { ActivityPopulationError } from "../../../../../src/backend/runs/queries/activity-population.js";
import { ActivitySnapshotError } from "../../../../../src/backend/runs/queries/activity-selection.js";


const RETIRED_MARKERS = [
  "is not registered",
  "does not exist",
  "has no span fold",
  "not in authority",
  "is not available",
  "degraded",
] as const;

describe("failureStatus", () => {
  it("returns a clear conversion next step for a current-only credential reader", () => {
    const result = failureStatus(new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_REQUIRED"));
    assert.equal(result.status, 409);
    assert.equal(result.body.code, "CREDENTIAL_CONVERSION_REQUIRED");
    assert.equal(result.body.message, ERROR_CATALOG.CREDENTIAL_CONVERSION_REQUIRED.text);
    assert.match(String(result.body.message), /Restart Relay/u);
  });
  it('returns a known conflict when workbook history protects a type definition', () => {
    const result = failureStatus(new WorkbookLibraryError('WORKBOOK_TYPE_IN_USE'));
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'WORKBOOK_TYPE_IN_USE');
    assert.equal(result.body.message, ERROR_CATALOG.WORKBOOK_TYPE_IN_USE.text);
  });
  it("serves closed catalog failures for SharePoint commands without private cause data", () => {
    const privateDetail = "private file URL, account and authentication response";
    const cases = [
      { error: new CommandBrowserError("COMMAND_BROWSER_BUSY", { cause: new Error(privateDetail) }), status: 409 },
      { error: new CommandBrowserClosureError([new Error(privateDetail)]), status: 500 },
      { error: new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED"), status: 400 },
      { error: new SharePointDownloadError("SHAREPOINT_DOWNLOAD_TOO_LARGE"), status: 409 },
      { error: new BrowserLoginError("sharepoint", "verify-landing", privateDetail, { observedUrl: "https://relay-audit-fixture-two-1.sharepoint.com/private?key=private" }), status: 409 },
    ];
    for (const { error, status } of cases) {
      const result = failureStatus(error);
      assert.equal(result.status, status);
      assert.equal(result.body.code, error.code);
      assert.equal(result.body.message, ERROR_CATALOG[error.code].text);
      assert.equal(result.body.retryable, false);
      assert.equal(JSON.stringify(result).includes(privateDetail), false);
      assert.equal(JSON.stringify(result).includes("key=private"), false);
    }
  });

  it("refuses Logs identity contradictions with the shared catalog code and text", () => {
    const refusal = failureStatus(new LogIdentityRefusedError("private native mismatch"));
    assert.equal(refusal.status, 409);
    assert.equal(refusal.body.code, "LOGS_IDENTITY_REFUSED");
    assert.equal(refusal.body.retryable, false);
    assert.equal(refusal.body.message, "Logs could not be ordered because some entries are missing or inconsistent.");
  });

  it("answers 400 with the catalogued code and text for a reused command id, keeping the id private", () => {
    assert.equal(Object.hasOwn(ERROR_CATALOG, "COMMAND_ID_REUSED"), true);
    assert.deepEqual(failureStatus(new CommandIdReusedError("cccccccc-0005-4000-8000-000500000000")), {
      status: 400,
      body: { state: "error", code: "COMMAND_ID_REUSED", message: ERROR_CATALOG.COMMAND_ID_REUSED.text, retryable: false },
    });
  });

  it("answers 404 for a not-found refusal whose wording carries no retired marker", () => {
    const { status, body } = failureStatus(
      new TargetNotFoundError("nothing here answers to run 0f2c; try the archive"),
    );
    assert.equal(status, 404);
    assert.equal(body.code, "TARGET_NOT_FOUND");
    assert.equal(body.retryable, false);
    assert.equal(body.message, "nothing here answers to run 0f2c; try the archive");
    for (const marker of RETIRED_MARKERS) {
      assert.equal(String(body.message).includes(marker), false, marker);
    }
  });

  it("answers 400 for a step-omission refusal, distinguishable from a shape failure", () => {
    const { status, body } = failureStatus(new StartStepOmissionRefusedError(
      "facts-invalid",
      "separations start step kronos-timecard omission facts are invalid at: lastDayWorked",
    ));
    assert.equal(status, 400);

    assert.equal(body.code, "START_STEP_OMISSION_REFUSED");
    const shapeFailure = failureStatus(z.strictObject({ step: z.string() }).safeParse({}).error);
    assert.equal(shapeFailure.status, 400);
    assert.notEqual(body.code, shapeFailure.body.code);
    assert.equal(body.retryable, false);
    assert.equal(
      body.message,
      "separations start step kronos-timecard omission facts are invalid at: lastDayWorked",
    );
  });

  it("answers 409 for a section refusal and 500+retryable for a degraded projection", () => {
    const unavailable = failureStatus(new SectionUnavailableError("this run carries no receipt"));
    assert.equal(unavailable.status, 409);
    assert.equal(unavailable.body.code, "SECTION_UNAVAILABLE");
    assert.equal(unavailable.body.retryable, false);

    const degraded = failureStatus(new ProjectionDegradedError("the fold refuses to serve counts"));
    assert.equal(degraded.status, 500);
    assert.equal(degraded.body.code, "PROJECTION_DEGRADED");
    assert.equal(degraded.body.retryable, true);
  });

  it("answers 503+retryable when a copy's history snapshot kept moving", () => {
    assert.deepEqual(failureStatus(new AuthoritySnapshotChangedError()), { status: 503,
      body: { state: "error", code: "STORAGE_SNAPSHOT_CHANGED", message: ERROR_CATALOG.STORAGE_SNAPSHOT_CHANGED.text, retryable: true } });
  });

  it("answers typed path-free corruption for a diagnostic readback failure", () => {
    const localPath = "/private/operator/.tracker/artifacts/missing";
    const corruption = failureStatus(new DiagnosticBundleCorruptError(
      "diagnostic bundle 00000000-0000-4000-8000-000000000004 is corrupt: an attachment could not be verified",
      { cause: new Error(`ENOENT ${localPath}`) },
    ));

    assert.equal(corruption.status, 500);
    assert.equal(corruption.body.code, "DIAGNOSTIC_BUNDLE_CORRUPT");
    assert.equal(corruption.body.retryable, false);
    assert.equal(String(corruption.body.message).includes(localPath), false);
  });

  it("distinguishes physical absence by kind while retaining legacy corruption catches", () => {
    const message = "diagnostic bundle 00000000-0000-4000-8000-000000000004: attachment 00000000-0000-4000-8000-000000000005 (screenshot) has no stored bytes";
    const missing = new DiagnosticBundleBytesMissingError(message, {
      cause: new Error("ENOENT /private/operator/diagnostic.artifact"),
    });
    assert.ok(missing instanceof DiagnosticBundleCorruptError);
    assert.deepEqual(failureStatus(missing), {
      status: 500,
      body: { state: "error", code: "DIAGNOSTIC_BUNDLE_BYTES_MISSING", message, retryable: false },
    });
    assert.equal(failureStatus(new DiagnosticBundleCorruptError(message)).body.code, "DIAGNOSTIC_BUNDLE_CORRUPT");
  });

  it("classifies buildActivityReportWire degraded refusal as PROJECTION_DEGRADED", () => {

    const activityAggregatesDegraded = failureStatus(
      new ProjectionDegradedError(
        "the run/queue projection is degraded and refuses to serve activity aggregates: unknown",
      ),
    );
    assert.equal(activityAggregatesDegraded.status, 500);
    assert.equal(activityAggregatesDegraded.body.code, "PROJECTION_DEGRADED");
    assert.equal(activityAggregatesDegraded.body.retryable, true);
  });

  it("answers 500 for an untyped throw even when it wears a retired marker", () => {

    for (const marker of RETIRED_MARKERS) {
      const { status, body } = failureStatus(new Error(`run 0f2c ${marker} on this host`));
      assert.equal(status, 500, marker);
      assert.equal(body.code, "INTERNAL_FAILURE", marker);
      assert.equal(body.retryable, false, marker);
      assert.equal(body.message, ERROR_CATALOG.INTERNAL_FAILURE.text, marker);
    }
  });

  it("answers 400 for a schema failure, ahead of every refusal kind", () => {
    const parsed = z.strictObject({ day: z.iso.date() }).safeParse({ day: "today" });
    assert.equal(parsed.success, false);
    const { status, body } = failureStatus(parsed.error);
    assert.equal(status, 400);
    assert.equal(body.code, "SCHEMA_INVALID");
  });

  it("answers 500 for a thrown non-Error rather than losing it", () => {
    const { status, body } = failureStatus("the projection threw a string");
    assert.equal(status, 500);
    assert.equal(body.code, "INTERNAL_FAILURE");
    assert.equal(body.message, ERROR_CATALOG.INTERNAL_FAILURE.text);
  });

  it("classifies a detector timeout ahead of the prepare refusal wrapper", async () => {
    const timeout = new PreflightRunnerTimeoutError(PreflightCheckIdSchema.parse("config.valid"), 1_000);
    const expected = { status: 409, body: { state: "error", code: "PREFLIGHT_TIMEOUT", message: `${ERROR_CATALOG.PREFLIGHT_TIMEOUT.text} (config.valid)`, retryable: false } };
    const wrapped = (cause: unknown) => new PreflightAdmissionRefusal("unavailable", "Preflight detectors could not verify readiness.", { cause });
    assert.deepEqual(failureStatus(timeout), expected);
    assert.deepEqual(failureStatus(new Error("outer", { cause: timeout })), expected);
    assert.deepEqual(failureStatus(new AggregateError([timeout], "runners")), expected);
    assert.deepEqual(failureStatus(wrapped(new AggregateError([new Error("sibling"), timeout], "runners"))), expected);
    const scope = PreflightAdmissionScopeSchema.parse({
      configSnapshotId: "11111111-1111-4111-8111-111111111111",
      configFingerprint: "a".repeat(64),
      descriptorFingerprint: "b".repeat(64),
      requestedCapabilities: ["dashboard.serve"],
    });
    const prepare = (fail: (check: PreflightCheckId) => Error) => createPreflightAdmission({
      clock: manualClock(new Date("2026-08-10T12:00:00-07:00")),
      scheduler: { schedule() { return { cancel() {} }; } },
      runners() {
        return requiredPreflightChecks(scope.requestedCapabilities).map(check => {
          const spec = PREFLIGHT_CHECKS.find(candidate => candidate.id === check);
          if (spec === undefined) throw new Error(`missing preflight check ${check}`);
          return { check, kind: spec.runner, async run() {
            if (check === "config.valid") throw fail(check);
            return { check, state: "healthy" as const, summary: `${check} healthy` };
          } };
        });
      },
      validate() {},
    }).prepare(scope, new AbortController().signal);
    await assert.rejects(prepare(check => new PreflightRunnerTimeoutError(check, 1_000)), (error: unknown) => {
      assert.deepEqual(failureStatus(error), expected);
      return true;
    });
    const unavailable = failureStatus(new PreflightAdmissionRefusal("unavailable", "Preflight evidence is unavailable for this exact scope; re-check readiness."));
    assert.equal(unavailable.status, 409);
    assert.equal(unavailable.body.code, "PREFLIGHT_UNAVAILABLE");
    assert.equal(unavailable.body.retryable, false);
    const blocked = failureStatus(new PreflightAdmissionRefusal("blocked", "Readiness checks blocked this worker."));
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "PREFLIGHT_BLOCKED");
    assert.equal(blocked.body.retryable, false);
    const changed = failureStatus(new AggregateError([new PreflightObservationChangedError()], "runners"));
    assert.equal(changed.status, 409);
    assert.equal(changed.body.code, "PREFLIGHT_OBSERVATION_CHANGED");
    assert.equal(changed.body.message, ERROR_CATALOG.PREFLIGHT_OBSERVATION_CHANGED.text);
    assert.equal(changed.body.retryable, false);
    await assert.rejects(prepare(() => new Error("disk full")), (error: unknown) => {
      const mapped = failureStatus(error);
      assert.equal(mapped.status, 409);
      assert.equal(mapped.body.code, "PREFLIGHT_UNAVAILABLE");
      assert.equal(mapped.body.message, "Preflight detectors could not verify readiness.");
      assert.equal(mapped.body.retryable, false);
      return true;
    });
    assert.equal(failureStatus(new Error("boom")).status, 500);
    assert.equal(failureStatus(new Error("boom")).body.code, "INTERNAL_FAILURE");
  });
});

it("returns fixed catalog text for a failed dashboard read while preserving its private cause", () => {
  const cause = new Error("private-query-detail");
  const error = new DashboardReadFailedError(cause);
  assert.equal(error.cause, cause);
  assert.deepEqual(failureStatus(error), { status: 500, body: { state: "error", code: "DASHBOARD_READ_FAILED", message: "This could not load. Try again.", retryable: false } });
});

it("returns the defined crash cleanup refusal without disclosing its private proof failure", () => {
  assert.deepEqual(failureStatus(new StartupCrashRecoveryRefusedError(new Error("private OS custody details"))), {
    status: 409, body: { state: "error", code: "STARTUP_CRASH_RECOVERY_REFUSED", message: ERROR_CATALOG.STARTUP_CRASH_RECOVERY_REFUSED.text, retryable: false },
  });
});

it("refuses an unreadable run by its typed error and not by matching its message", () => {
  const body = { state: "error", code: "RUN_UNREADABLE", message: ERROR_CATALOG.RUN_UNREADABLE.text, retryable: false };
  assert.deepEqual(failureStatus(new RunUnreadableError()), { status: 409, body });
  assert.notEqual(failureStatus(new Error(ERROR_CATALOG.RUN_UNREADABLE.text)).status, 409);
});

type CatalogedCase = {
  name: string;
  code: ErrorCatalogCode;
  error: CatalogedError | CatalogedAggregateError | CanonicalCredentialError | CredentialMaintenanceHold;
  status: number;
  retryable: boolean;
};

const catalogedCases: readonly CatalogedCase[] = [
  { name: "credential hold", error: new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING"), code: "CREDENTIAL_OPERATION_PENDING", status: 409, retryable: false },
  { name: "busy credential store", error: new CanonicalCredentialError("CREDENTIAL_BUSY"),
    code: "CREDENTIAL_BUSY", status: 500, retryable: false },
  { name: "credential conflict", error: new CanonicalCredentialError("CREDENTIAL_CONFLICT"),
    code: "CREDENTIAL_CONFLICT", status: 500, retryable: false },
  { name: "uncertain credential state", error: new CanonicalCredentialError("CREDENTIAL_UNCERTAIN"),
    code: "CREDENTIAL_UNCERTAIN", status: 500, retryable: false },
  { name: "unavailable credential store", error: new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE"),
    code: "CREDENTIAL_UNAVAILABLE", status: 500, retryable: false },
  { name: "OCR source refusal", error: new OcrSourceRefusedError(), code: "OCR_SOURCE_REFUSED", status: 409, retryable: false },
  { name: "OCR review refusal", error: new OcrReviewRefusedError(), code: "OCR_REVIEW_REFUSED", status: 409, retryable: false },
  { name: "startup crash recovery refusal", error: new StartupCrashRecoveryRefusedError(new Error("private")), code: "STARTUP_CRASH_RECOVERY_REFUSED", status: 409, retryable: false },
  { name: "assistant authorization refusal", error: new AssistantAuthorizationError("private", "ASSISTANT_SUBJECT_MISMATCH"),
    code: "ASSISTANT_SUBJECT_MISMATCH", status: 409, retryable: false },
  { name: "default assistant authorization refusal", error: new AssistantAuthorizationError("private"), code: "ASSISTANT_BINDING_STALE", status: 409, retryable: false },
  { name: "reused command id", error: new CommandIdReusedError("cccccccc-0005-4000-8000-000500000000"), code: "COMMAND_ID_REUSED", status: 400, retryable: false },
  { name: "sample run refusal", error: new SampleRunRefusedError(), code: "SAMPLE_RUN_REFUSED", status: 409, retryable: false },
  { name: "Logs identity refusal", error: new LogIdentityRefusedError("private"), code: "LOGS_IDENTITY_REFUSED", status: 409, retryable: false },
  { name: "Logs display refusal", error: new LogDisplayRefusedError(), code: "RUN_LOG_DISPLAY_VALUE_UNMAPPED", status: 409, retryable: false },
  { name: "busy command browser", error: new CommandBrowserError("COMMAND_BROWSER_BUSY"), code: "COMMAND_BROWSER_BUSY", status: 409, retryable: false },
  { name: "cancelled command browser", error: new CommandBrowserError("COMMAND_BROWSER_CANCELLED"), code: "COMMAND_BROWSER_CANCELLED", status: 409, retryable: false },
  { name: "unproved command browser closure", error: new CommandBrowserClosureError([new Error("private")]), code: "COMMAND_BROWSER_CLOSURE_UNPROVED", status: 500, retryable: false },
  { name: "stale profile session", error: new ProfileSessionRefusedError("PROFILE_SESSION_STALE"), code: "PROFILE_SESSION_STALE", status: 409, retryable: false },
  { name: "profile session browser closure", error: new ProfileSessionRefusedError("BROWSER_CLOSURE_UNPROVED"), code: "BROWSER_CLOSURE_UNPROVED", status: 409, retryable: false },
  { name: "profile upgrade hold", error: new ProfileSessionRefusedError("STORAGE_PROFILE_UPGRADE_REFUSED"), code: "STORAGE_PROFILE_UPGRADE_REFUSED", status: 409, retryable: false },
  { name: "profile browser root refusal", error: new ProfileBrowserRootRefusalError(), code: "PROFILE_BROWSER_ROOT_REFUSED", status: 409, retryable: false },
  { name: "profile runtime start failure", error: new ProfileRuntimeStartFailedError({ cause: new Error("private") }),
    code: "PROFILE_RUNTIME_START_FAILED", status: 500, retryable: false },
  { name: "superseded read", error: new ReadSupersededError(), code: "READ_SUPERSEDED", status: 409, retryable: false },
  { name: "restarted read lane", error: new ReadLaneRestartedError(), code: "READ_LANE_RESTARTED", status: 409, retryable: true },
  { name: "changed storage snapshot", error: new AuthoritySnapshotChangedError(), code: "STORAGE_SNAPSHOT_CHANGED", status: 503, retryable: true },
  { name: "overtaken dashboard snapshot", error: new DashboardSnapshotOvertakenError(), code: "DASHBOARD_SNAPSHOT_OVERTAKEN", status: 503, retryable: true },
  { name: "failed dashboard read", error: new DashboardReadFailedError(new Error("private")), code: "DASHBOARD_READ_FAILED", status: 500, retryable: false },
  { name: "expired activity snapshot", error: new ActivitySnapshotError("ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED"),
    code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED", status: 409, retryable: false },
  { name: "invalid activity range", error: new ActivityPopulationError("ACTIVITY_POPULATION_RANGE_INVALID"), code: "ACTIVITY_POPULATION_RANGE_INVALID", status: 400, retryable: false },
  { name: "invalid activity browse", error: new ActivityPopulationError("ACTIVITY_POPULATION_BROWSE_INVALID"),
    code: "ACTIVITY_POPULATION_BROWSE_INVALID", status: 400, retryable: false },
  { name: "mismatched activity source", error: new ActivityPopulationError("ACTIVITY_POPULATION_SOURCE_MISMATCH"),
    code: "ACTIVITY_POPULATION_SOURCE_MISMATCH", status: 500, retryable: false },
  { name: "unavailable activity page", error: new ActivityPopulationError("ACTIVITY_POPULATION_PAGE_UNAVAILABLE"),
    code: "ACTIVITY_POPULATION_PAGE_UNAVAILABLE", status: 409, retryable: false },
  { name: "missing workbook", error: new WorkbookLibraryError("WORKBOOK_NOT_FOUND"), code: "WORKBOOK_NOT_FOUND", status: 404, retryable: false },
  { name: "unavailable workbook revision", error: new WorkbookLibraryError("WORKBOOK_REVISION_UNAVAILABLE"), code: "WORKBOOK_REVISION_UNAVAILABLE", status: 404, retryable: false },
  { name: "invalid workbook", error: new WorkbookLibraryError("WORKBOOK_INVALID"), code: "WORKBOOK_INVALID", status: 400, retryable: false },
  { name: "workbook name conflict", error: new WorkbookLibraryError("WORKBOOK_NAME_EXISTS"), code: "WORKBOOK_NAME_EXISTS", status: 409, retryable: false },
  { name: "corrupt workbook storage", error: new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT"), code: "WORKBOOK_STORAGE_CORRUPT", status: 500, retryable: false },
  { name: "unsupported SharePoint link", error: new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED"), code: "SHAREPOINT_LINK_UNSUPPORTED", status: 400, retryable: false },
  { name: "failed SharePoint download", error: new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED"), code: "SHAREPOINT_DOWNLOAD_FAILED", status: 409, retryable: false },
  { name: "SharePoint sign-in failure", error: new BrowserLoginError("sharepoint", "verify-landing", "private", { observedUrl: "https://relay-audit-fixture-two-1.sharepoint.com/" }),
    code: "SHAREPOINT_SIGN_IN_FAILED", status: 409, retryable: false },
];

describe("failureStatus maps catalogued errors through the catalog HTTP table", () => {
  it.each(catalogedCases)("keeps the status, code, text and retry flag of a $name", ({ error, code, status, retryable }) => {
    assert.deepEqual(failureStatus(error), {
      status, body: { state: "error", code, message: ERROR_CATALOG[code].text, retryable },
    });
  });

  it("answers an unbranched catalogued code with its table status and retry flag", () => {
    assert.deepEqual(failureStatus(new CatalogedError("DASHBOARD_READ_MODEL_UNAVAILABLE", {
      disposition: "unavailable", retryable: true, wireText: "catalog",
    }, "private read-model detail")), {
      status: 503,
      body: { state: "error", code: "DASHBOARD_READ_MODEL_UNAVAILABLE", message: ERROR_CATALOG.DASHBOARD_READ_MODEL_UNAVAILABLE.text, retryable: true },
    });
  });

  it.each([
    { error: new ProtectedSubjectDisplayRefusedError(), code: "PROTECTED_SUBJECT_DISPLAY_REFUSED" },
    { error: new SampleRunRefusedError(), code: "SAMPLE_RUN_REFUSED" },
    { error: new ActivitySnapshotError("ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED"), code: "ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED" },
    { error: new ActivityPopulationError("ACTIVITY_POPULATION_PAGE_UNAVAILABLE"), code: "ACTIVITY_POPULATION_PAGE_UNAVAILABLE" },
    { error: new WorkbookLibraryError("WORKBOOK_NAME_EXISTS"), code: "WORKBOOK_NAME_EXISTS" },
  ])("preserves the public message for $code", ({ error, code }) => {
    error.message = "Public refusal detail";
    assert.equal(error.wireText, "message");
    assert.deepEqual(failureStatus(error), {
      status: 409, body: { state: "error", code, message: "Public refusal detail", retryable: false },
    });
  });

  it("uses the disposition of the error even when a different class uses the same code", () => {
    const error = new ProfileSessionRefusedError("DASHBOARD_READ_MODEL_UNAVAILABLE");
    assert.deepEqual(failureStatus(error), {
      status: 409,
      body: { state: "error", code: "DASHBOARD_READ_MODEL_UNAVAILABLE", message: ERROR_CATALOG.DASHBOARD_READ_MODEL_UNAVAILABLE.text, retryable: false },
    });
  });

  it("keeps a degraded projection a retryable failure outside the catalog table", () => {
    assert.deepEqual(failureStatus(new ProjectionDegradedError("the fold refuses to serve")), {
      status: 500, body: { state: "error", code: "PROJECTION_DEGRADED", message: "the fold refuses to serve", retryable: true },
    });
  });

  it("keeps a SharePoint sign-in failure wrapped in another error a conflict", () => {
    const login = new BrowserLoginError("sharepoint", "verify-landing", "private", { observedUrl: "https://relay-audit-fixture-two-1.sharepoint.com/" });
    assert.deepEqual(failureStatus(new Error("outer", { cause: login })), {
      status: 409, body: { state: "error", code: "SHAREPOINT_SIGN_IN_FAILED", message: ERROR_CATALOG.SHAREPOINT_SIGN_IN_FAILED.text, retryable: false },
    });
  });
});
