import { catalogEntry, EmptyParametersSchema } from "./error-catalog-entry.js";
import { WORKFLOW_ERRORS } from "./error-catalog-workflow.js";
import { RUNTIME_ERRORS } from "./error-catalog-runtime.js";
import { SESSION_ERRORS } from "./error-catalog-session.js";
import { DASHBOARD_ERRORS } from "./error-catalog-dashboard.js";

export const TASK_ERRORS = Object.freeze({
  COMPENSATION_RECONCILE_REQUIRED: catalogEntry("An earlier compensation reservation has a different target. Reconcile the employee record in UCPath before continuing.", EmptyParametersSchema),
  ...WORKFLOW_ERRORS,
  ...RUNTIME_ERRORS,
  ...SESSION_ERRORS,
  ...DASHBOARD_ERRORS,
  SETTINGS_INITIAL_READ_UNAVAILABLE: catalogEntry(
    "Settings could not load. Reload the page.",
    EmptyParametersSchema,
  ),
  SETTINGS_REFRESH_UNAVAILABLE: catalogEntry(
    "Settings could not refresh. Your drafts are kept.",
    EmptyParametersSchema,
  ),
  SETTINGS_DRAFT_INVALID: catalogEntry(
    "Check the draft values. Nothing was sent.",
    EmptyParametersSchema,
  ),
  PROTECTED_SETTINGS_DRAFT_INVALID: catalogEntry(
    "Check the credential draft. Nothing was sent.",
    EmptyParametersSchema,
  ),
  SETTINGS_PATH_PICKER_BUSY: catalogEntry(
    "A folder picker is already open.",
    EmptyParametersSchema,
  ),
  SETTINGS_PATH_PICKER_TIMEOUT: catalogEntry(
    "The folder picker timed out. Try again.",
    EmptyParametersSchema,
  ),
  SETTINGS_PATH_PICKER_UNSUPPORTED: catalogEntry(
    "The folder picker is unavailable on this computer.",
    EmptyParametersSchema,
  ),
  SETTINGS_PATH_PICKER_FAILED: catalogEntry(
    "The folder picker did not open. Try again.",
    EmptyParametersSchema,
  ),
  COMMAND_RESULT_IDENTITY_MISMATCH: catalogEntry(
    "The response did not match the request.",
    EmptyParametersSchema,
  ),
  COMMAND_READBACK_MISMATCH: catalogEntry(
    "The result could not be confirmed. Check the current state.",
    EmptyParametersSchema,
  ),
  DASHBOARD_AUTHORITY_REPLACED: catalogEntry(
    "The dashboard changed before the result could be confirmed.",
    EmptyParametersSchema,
  ),
  COMMAND_REFUSED: catalogEntry(
    "That was refused. Review the current state.",
    EmptyParametersSchema,
  ),
  COMMAND_CONFLICT: catalogEntry(
    "A newer change conflicts with this. Refresh and review.",
    EmptyParametersSchema,
  ),
  COMMAND_CONFIRMATION_REQUIRED: catalogEntry(
    "Confirm to continue.",
    EmptyParametersSchema,
  ),
  COMMAND_DISPATCH_FAILED: catalogEntry(
    "That could not be sent. Try again.",
    EmptyParametersSchema,
  ),
  ONBOARDING_DUO_DIAGNOSTIC_LOG_UNAVAILABLE: catalogEntry("Duo logging is unavailable.", EmptyParametersSchema),
  DASHBOARD_FRONTEND_NOT_OWNED: catalogEntry(
    "This page was not started by this Relay. Close it and restart.",
    EmptyParametersSchema,
  ),
  SETTINGS_SAVE_UNCONFIRMED: catalogEntry(
    "Save unconfirmed. Check the saved value. Leave it if right.",
    EmptyParametersSchema,
  ),
  RUNTIME_OFFLINE_OPERATION_UNAVAILABLE: catalogEntry(
    "This offline operation is busy, expired or used. Your data is kept.",
    EmptyParametersSchema,
  ),
  RUNTIME_OLD_BUILD_ARTIFACTS: catalogEntry(
    "This installation has leftovers from an older build. Use the clean-start steps.",
    EmptyParametersSchema,
  ),
  ARTIFACT_READ_CLOSURE_UNPROVED: catalogEntry(
    "A file reader may not have closed. Keep this profile stopped.",
    EmptyParametersSchema,
  ),
  SPREADSHEET_WORKSHEET_REFERENCE_INVALID: catalogEntry(
    "This workbook has a bad worksheet reference. Export a new XLSX copy.",
    EmptyParametersSchema,
  ),
  SPREADSHEET_WORKBOOK_XML_INVALID: catalogEntry(
    "This workbook could not be read. Export a new XLSX copy.",
    EmptyParametersSchema,
  ),
  SPREADSHEET_DIMENSIONS_INVALID: catalogEntry(
    "This workbook has a bad worksheet range. Export a new XLSX copy.",
    EmptyParametersSchema,
  ),
  SHAREPOINT_LINK_UNSUPPORTED: catalogEntry("Use a direct workbook file link from the SharePoint site.", EmptyParametersSchema),
  SHAREPOINT_DOWNLOAD_FAILED: catalogEntry("The SharePoint workbook download could not be verified.", EmptyParametersSchema),
  SHAREPOINT_DOWNLOAD_TOO_LARGE: catalogEntry("The SharePoint workbook is over the 20 MiB download limit.", EmptyParametersSchema),
  COMMAND_BROWSER_BUSY: catalogEntry("Another browser task is still running or closing.", EmptyParametersSchema),
  COMMAND_BROWSER_CANCELLED: catalogEntry("The browser task was cancelled before it finished.", EmptyParametersSchema),
  COMMAND_BROWSER_UNAVAILABLE: catalogEntry("The browser task could not get its profile and session.", EmptyParametersSchema),
  COMMAND_BROWSER_CLOSURE_UNPROVED: catalogEntry("The browser or sign-in may not have closed. The profile is kept.", EmptyParametersSchema),
  ACTIVITY_POPULATION_RANGE_INVALID: catalogEntry(
    "The Analytics date range is invalid.",
    EmptyParametersSchema,
  ),
  ACTIVITY_POPULATION_BROWSE_INVALID: catalogEntry(
    "The Analytics selection is invalid.",
    EmptyParametersSchema,
  ),
  ACTIVITY_POPULATION_WORKFLOW_UNAVAILABLE: catalogEntry(
    "This workflow has no runs in the selected Analytics period.",
    EmptyParametersSchema,
  ),
  ACTIVITY_POPULATION_PAGE_UNAVAILABLE: catalogEntry(
    "This page is unavailable. Return to Analytics and choose a total.",
    EmptyParametersSchema,
  ),
  ACTIVITY_POPULATION_RUN_UNAVAILABLE: catalogEntry(
    "This run is not part of the selected Analytics result.",
    EmptyParametersSchema,
  ),
  ACTIVITY_POPULATION_CONTENT_MISMATCH: catalogEntry(
    "The Analytics results changed. Select the period again.",
    EmptyParametersSchema,
  ),
  ACTIVITY_POPULATION_SOURCE_MISMATCH: catalogEntry(
    "The Analytics report and its runs disagree.",
    EmptyParametersSchema,
  ),
  ACTIVITY_SNAPSHOT_INVALID_OR_EXPIRED: catalogEntry(
    "The Analytics selection expired. Select the period again.",
    EmptyParametersSchema,
  ),
  ACTIVITY_SNAPSHOT_STALE_OR_SELECTION_MISMATCH: catalogEntry(
    "The Analytics selection is out of date. Select the period again.",
    EmptyParametersSchema,
  ),
  ACTIVITY_SNAPSHOT_CONTENT_MISMATCH: catalogEntry(
    "The Analytics report changed. Select the period again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_BLOCKED: catalogEntry(
    "Readiness checks blocked this worker. Check Settings; the queued run waits.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_OBSERVATION_CHANGED: catalogEntry(
    "Storage changed before the next run was claimed. Check again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_TIMEOUT: catalogEntry(
    "A readiness check took too long. Check again.",
    EmptyParametersSchema,
  ),
  BULK_CHILD_ERRORED: catalogEntry(
    "An error stopped the batch at this item. Nothing changed for it.",
    EmptyParametersSchema,
  ),
});
