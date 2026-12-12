import { ReadLaneRestartedError, ReadSupersededError } from "../../../storage/sqlite/dashboard-read-host.js";
import { ProfileRuntimeStartFailedError,ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import { ActivityPopulationError } from "../../../runs/queries/activity-population.js";
import { ActivitySnapshotError } from "../../../runs/queries/activity-selection.js";
import { CommandBrowserClosureError,CommandBrowserError } from "../../../runtime/browser/command-browser.js";
import { AuthoritySnapshotChangedError } from "../../../storage/sqlite/authority-errors.js";
import { ProfileBrowserRootRefusalError } from "../../../storage/admission/admission-identity.js";
import { browserLoginFailure } from "../../../systems/browser-shared/login-contract.js";
import { SharePointDownloadError } from "../../../systems/sharepoint/driver/interpreter.js";
import { WorkbookLibraryError } from "../../../workbooks/workbook-library-error.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { DashboardReadFailedError, DashboardSnapshotOvertakenError } from "../../../runs/commands/refusals.js";
import type { failureStatus, wireError as makeWireError } from "./failure-status.js";

type Failure = ReturnType<typeof failureStatus>;

const workbookConflicts = new Set([
  "WORKBOOK_NAME_EXISTS",
  "WORKBOOK_VERSION_NAME_EXISTS",
  "WORKBOOK_OPERATION_CONFLICT",
  "WORKBOOK_VERSION_CONFLICT",
  "WORKBOOK_VERSION_IN_USE",
  "WORKBOOK_TYPE_IN_USE",
  "WORKBOOK_LIBRARY_IN_USE",
  "WORKBOOK_INTAKE_SOURCE_CONFLICT",
  "WORKBOOK_METADATA_UNSUPPORTED",
  "WORKBOOK_SYNC_LINK_REQUIRED",
  "WORKBOOK_SYNC_CONTEXT_CHANGED",
  "WORKBOOK_SYNC_IMPORT_FAILED",
  "WORKBOOK_SYNC_LAYOUT_CHANGED",
]);

function workbookStatus(code: string): Failure["status"] {
  if (code === "WORKBOOK_NOT_FOUND" || code === "WORKBOOK_REVISION_UNAVAILABLE") return 404;
  if (code === "WORKBOOK_INVALID") return 400;
  return workbookConflicts.has(code) ? 409 : 500;
}

export function serviceFailure(error: unknown, wireError: typeof makeWireError): Failure | undefined {
  if (error instanceof CommandBrowserError || error instanceof CommandBrowserClosureError) return {
    status: error.code === "COMMAND_BROWSER_CLOSURE_UNPROVED" ? 500 : 409,
    body: wireError(error.code, ERROR_CATALOG[error.code].text, false),
  };
  if (error instanceof ProfileSessionRefusedError || error instanceof ProfileBrowserRootRefusalError) return { status: 409, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  if (error instanceof ProfileRuntimeStartFailedError) return { status: 500, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  if (error instanceof ReadSupersededError) return { status: 409, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  if (error instanceof ReadLaneRestartedError) return { status: 409, body: wireError(error.code, ERROR_CATALOG[error.code].text, true) };
  if (error instanceof AuthoritySnapshotChangedError) return { status: 503, body: wireError(error.code, ERROR_CATALOG[error.code].text, true) };
  if (error instanceof DashboardSnapshotOvertakenError) return { status: 503, body: wireError(error.code, ERROR_CATALOG[error.code].text, true) };
  if (error instanceof DashboardReadFailedError) return { status: 500, body: wireError("DASHBOARD_READ_FAILED", ERROR_CATALOG.DASHBOARD_READ_FAILED.text, false) };
  return queryFailure(error, wireError);
}

function queryFailure(error: unknown, wireError: typeof makeWireError): Failure | undefined {
  if (error instanceof ActivitySnapshotError) return { status: 409, body: wireError(error.code, error.message, false) };
  if (error instanceof ActivityPopulationError) return { status: error.code === "ACTIVITY_POPULATION_RANGE_INVALID" || error.code === "ACTIVITY_POPULATION_BROWSE_INVALID" ? 400 : error.code === "ACTIVITY_POPULATION_SOURCE_MISMATCH" ? 500 : 409, body: wireError(error.code, error.message, false) };
  if (error instanceof WorkbookLibraryError) return { status: workbookStatus(error.code), body: wireError(error.code, error.message, false) };
  if (error instanceof SharePointDownloadError) return { status: error.code === "SHAREPOINT_LINK_UNSUPPORTED" ? 400 : 409, body: wireError(error.code, ERROR_CATALOG[error.code].text, false) };
  const loginFailure = browserLoginFailure(error);
  if (loginFailure?.system === "sharepoint") return { status: 409, body: wireError(loginFailure.code, ERROR_CATALOG[loginFailure.code].text, false) };
  return undefined;
}
