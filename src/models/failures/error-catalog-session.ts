import { z } from "zod";
import { BoundarySourceSchema } from "./boundary-failure.js";
import { catalogEntry, EmptyParametersSchema } from "./error-catalog-entry.js";

export const SESSION_ERRORS = Object.freeze({
  SHIBBOLETH_STALE_REQUEST: catalogEntry(
    "Sign-in expired partway. Run it again.",
    EmptyParametersSchema,
  ),
  SSO_FIRST_FACTOR_REJECTED: catalogEntry(
    "The UCSD sign-in rejected the password.",
    EmptyParametersSchema,
  ),
  LANDING_PROBE_UNAVAILABLE: catalogEntry(
    "Sign-in did not finish, and the stalled page could not be read.",
    EmptyParametersSchema,
  ),
  AUTHENTICATED_LANDING_MISSING: catalogEntry(
    "Sign-in did not finish.",
    EmptyParametersSchema,
  ),
  TRAINING_REMINDER_REPEATED: catalogEntry(
    "The UCSD training reminder came back after Continue Log In.",
    EmptyParametersSchema,
  ),
  UCPATH_MAINTENANCE: catalogEntry(
    "UCPath is down for maintenance. Try again later.",
    EmptyParametersSchema,
  ),
  UCPATH_SIGN_IN_FAILED: catalogEntry(
    "UCPath sign-in failed.",
    EmptyParametersSchema,
  ),
  CRM_SIGN_IN_FAILED: catalogEntry(
    "Relay could not identify where CRM sign-in stopped.",
    EmptyParametersSchema,
  ),
  ONBASE_SESSION_HELD: catalogEntry("Another session holds OnBase. Its browser must close first.", EmptyParametersSchema),
  ONBASE_IMPORT_UNPROVED: catalogEntry("The OnBase document import could not be verified. Review the saved details.", EmptyParametersSchema),
  ONBASE_SIGN_IN_FAILED: catalogEntry(
    "OnBase sign-in failed.",
    EmptyParametersSchema,
  ),
  KUALI_SIGN_IN_FAILED: catalogEntry(
    "Kuali sign-in failed.",
    EmptyParametersSchema,
  ),
  SERVICENOW_SIGN_IN_FAILED: catalogEntry(
    "ServiceNow sign-in failed.",
    EmptyParametersSchema,
  ),
  I9_SIGN_IN_FAILED: catalogEntry(
    "I-9 sign-in failed.",
    EmptyParametersSchema,
  ),
  I9_LOOKUP_FAILED: catalogEntry(
    "The I-9 record could not be read. Review the page before retrying.",
    EmptyParametersSchema,
  ),
  I9_LOOKUP_AMBIGUOUS: catalogEntry(
    "I-9 search did not find exactly one employee with this name.",
    EmptyParametersSchema,
  ),
  I9_AUDIT_INCONCLUSIVE: catalogEntry(
    "The I-9 audit did not establish whether Section 2 was signed.",
    EmptyParametersSchema,
  ),
  I9_SEARCH_INCOMPLETE_RECORD: catalogEntry(
    "I-9 search found only records awaiting completion of Section 1 or Section 2.",
    EmptyParametersSchema,
  ),
  NEW_KRONOS_SIGN_IN_FAILED: catalogEntry(
    "New Kronos sign-in failed.",
    EmptyParametersSchema,
  ),
  OLD_KRONOS_SIGN_IN_FAILED: catalogEntry(
    "Old Kronos sign-in failed.",
    EmptyParametersSchema,
  ),
  SHAREPOINT_SIGN_IN_FAILED: catalogEntry(
    "SharePoint sign-in failed.",
    EmptyParametersSchema,
  ),
  ERROR_CATALOG_CODE_UNREGISTERED: catalogEntry(
    "Relay did not recognize this failure. Open the run in Logs.",
    EmptyParametersSchema,
  ),
  INTERNAL_FAILURE: catalogEntry(
    "Relay could not complete this request. Try again.",
    EmptyParametersSchema,
  ),
  BOUNDARY_VALIDATION_FAILED: catalogEntry(
    "The data sent was not in the expected form.",
    z.strictObject({ source: BoundarySourceSchema }),
  ),
  RERUN_SOURCE_READ_FAILED: catalogEntry("Couldn't read the earlier run. Try again.", EmptyParametersSchema),
  DASHBOARD_REPLY_UNREADABLE: catalogEntry("The dashboard could not read the server's reply.", EmptyParametersSchema),
  RERUN_SOURCE_INPUT_PROTECTED: catalogEntry(
    "The original input can't be reused; use Start run.",
    EmptyParametersSchema,
  ),
  RERUN_BROWSER_MODE_UNKNOWN: catalogEntry(
    "The original browser mode is unknown; use Start run.",
    EmptyParametersSchema,
  ),
  QUEUE_READ_UNAVAILABLE: catalogEntry(
    "The queue could not load. Reload the page.",
    EmptyParametersSchema,
  ),
  TASK_UNHANDLED_FAILURE: catalogEntry(
    "This task stopped for an unknown reason. Open the run in Logs.",
    EmptyParametersSchema,
  ),
  CAPABILITY_UNAVAILABLE: catalogEntry(
    "This step could not start because something it needs is unavailable.",
    EmptyParametersSchema,
  ),
  BROWSER_SESSION_ACQUISITION_TIMEOUT: catalogEntry(
    "Sign-in took too long. Run it again; if it repeats, check Sessions.",
    EmptyParametersSchema,
  ),
  ERROR_CATALOG_FORMAT_FAILED: catalogEntry(
    "The failure could not be shown safely.",
    EmptyParametersSchema,
  ),
});
