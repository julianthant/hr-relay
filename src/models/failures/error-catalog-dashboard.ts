import { catalogEntry, EmptyParametersSchema } from "./error-catalog-entry.js";

export const DASHBOARD_ERRORS = Object.freeze({
  SEARCH_UNAVAILABLE: catalogEntry("Search is unavailable. Reopen it and try again.", EmptyParametersSchema),
  SEARCH_LIBRARY_UNAVAILABLE: catalogEntry("Spreadsheets are unavailable. Reopen search and try again.", EmptyParametersSchema),
  SEARCH_SUBJECT_UNAVAILABLE: catalogEntry("Subject unavailable", EmptyParametersSchema),
  NOTIFICATION_SOURCE_UNAVAILABLE: catalogEntry("Notification details are unavailable. Review the inbox before relying on this.", EmptyParametersSchema),
  NOTIFICATION_HISTORY_INCOMPLETE: catalogEntry("Notification history is incomplete. Check the affected work.", EmptyParametersSchema),
  NOTIFICATION_OBSERVATION_FAILED: catalogEntry("Some notifications may be missing.", EmptyParametersSchema),
  NOTIFICATION_RECEIPT_MISSING: catalogEntry("Some notifications may be missing.", EmptyParametersSchema),
  NOTIFICATION_REFRESH_PENDING: catalogEntry("Refreshing notifications…", EmptyParametersSchema),
  NOTIFICATION_COMMAND_PENDING: catalogEntry("Notification change pending.", EmptyParametersSchema),
  NOTIFICATION_TARGET_UNAVAILABLE: catalogEntry(
    "This notification’s target is gone. Refresh the inbox.",
    EmptyParametersSchema,
  ),
  NOTIFICATION_ARCHIVE_RETIRED: catalogEntry(
    "Archived notification targets are no longer available.",
    EmptyParametersSchema,
  ),
  LOGGING_UNAVAILABLE: catalogEntry(
    "Debug logging is unavailable. Check the local fault log.",
    EmptyParametersSchema,
  ),
  DASHBOARD_ERROR_REPORT_UNAVAILABLE: catalogEntry(
    "Dashboard error report was not recorded",
    EmptyParametersSchema,
  ),
  DASHBOARD_PAGE_FAILED: catalogEntry("This page could not be shown. Open the dashboard again.", EmptyParametersSchema),
  COMMAND_ID_REUSED: catalogEntry("This command ID was reused with different content.", EmptyParametersSchema),
  READ_SUPERSEDED: catalogEntry("A newer request from this tab replaced this one.", EmptyParametersSchema),
  READ_LANE_RESTARTED: catalogEntry("The dashboard reader restarted. Try again.", EmptyParametersSchema),
  DASHBOARD_SNAPSHOT_OVERTAKEN: catalogEntry("The dashboard is catching up. Trying again.", EmptyParametersSchema),
  DASHBOARD_READ_FAILED: catalogEntry("This could not load. Try again.", EmptyParametersSchema),
  LOGS_IDENTITY_REFUSED: catalogEntry(
    "Logs could not be ordered because some entries are missing or inconsistent.",
    EmptyParametersSchema,
  ),
  LOGS_READ_FAILED_TITLE: catalogEntry(
    "Couldn't refresh logs",
    EmptyParametersSchema,
  ),
  LOGS_UNAVAILABLE_TITLE: catalogEntry(
    "Logs unavailable",
    EmptyParametersSchema,
  ),
  EXPLORER_TASK_BINDING_UNAVAILABLE: catalogEntry(
    "This workflow is unavailable because one of its tasks is not registered.",
    EmptyParametersSchema,
  ),
  DASHBOARD_DAY_INVALID: catalogEntry(
    "The work date is invalid. Choose a valid date.",
    EmptyParametersSchema,
  ),
  DASHBOARD_DAY_FUTURE: catalogEntry(
    "A future work date cannot be selected.",
    EmptyParametersSchema,
  ),
  DASHBOARD_WORKFLOW_UNAVAILABLE: catalogEntry(
    "This workflow is not available to select.",
    EmptyParametersSchema,
  ),
  DAILY_RECORDS_RUN_UNREADABLE: catalogEntry(
    "Daily records could not read a run. Open that run's Logs.",
    EmptyParametersSchema,
  ),
  SESSIONS_UNAVAILABLE: catalogEntry(
    "Sessions are unavailable.",
    EmptyParametersSchema,
  ),
  COMMAND_OUTCOME_UNCERTAIN: catalogEntry(
    "It is unclear whether this finished. Check before trying again.",
    EmptyParametersSchema,
  ),
});
