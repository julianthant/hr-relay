import { catalogEntry, EmptyParametersSchema } from "./error-catalog-entry.js";

export const RUNTIME_ERRORS = Object.freeze({
  WRITE_COMMITTED_EFFECT_ABSENT: catalogEntry("The earlier Save is gone from UCPath. Check it, then rerun.", EmptyParametersSchema),
  WRITE_NOT_STARTED: catalogEntry("The new save could not start. Nothing was saved again.", EmptyParametersSchema),
  EARLIER_HIRE_UNREADABLE: catalogEntry("Relay could not read earlier hire history. Ask support to repair it before starting this hire again.", EmptyParametersSchema),
  EARLIER_SAVE_NOT_REVIEWED: catalogEntry("Check the earlier transaction in UCPath.", EmptyParametersSchema),
  TRANSACTION_NOT_REVIEWED: catalogEntry("UCPath shows another transaction for this person. Start the run again to review it.", EmptyParametersSchema),
  EARLIER_RUN_DELETED: catalogEntry("The earlier run was deleted. Start a new run.", EmptyParametersSchema),
  EARLIER_SAVE_UNREADABLE: catalogEntry("Relay could not read an earlier save. Ask support to check it.", EmptyParametersSchema),
  EARLIER_SAVE_UNRESOLVED: catalogEntry("An earlier run may already have saved this record.", EmptyParametersSchema),
  WRITE_BUILD_CHANGED: catalogEntry("Relay was updated after approval. Retry the run to approve it again.", EmptyParametersSchema),
  RUNTIME_LIFETIME_LOCK_RELEASED: catalogEntry("Relay has closed. Restart it to continue.", EmptyParametersSchema),
  RUNTIME_ALREADY_RUNNING: catalogEntry("Relay is already running. Close it before starting another.", EmptyParametersSchema),
  PRIVATE_FILE_LOCK_UNAVAILABLE: catalogEntry("Local storage is busy. Wait for the other operation, then try again.", EmptyParametersSchema),
  DATABASE_WRITER_UNAVAILABLE: catalogEntry("Saved data was busy too long. Nothing was written. Try again.", EmptyParametersSchema),
  BROWSER_CLOSURE_UNPROVED: catalogEntry("The browser may not have closed. No file or credential changed.", EmptyParametersSchema),
  BROWSER_ROOT_UNAVAILABLE: catalogEntry("The browser could not be verified and stays unavailable until recovery succeeds.", EmptyParametersSchema),
  BROWSER_PROFILE_STILL_CLOSING: catalogEntry("The browser profile is still closing. Wait for it to close.", EmptyParametersSchema),
  STARTUP_CRASH_RECOVERY_REFUSED: catalogEntry("Saved runs and writes could not be reconciled after a crash.", EmptyParametersSchema),
  STARTUP_PROCESS_CLOSED: catalogEntry("A process left by a crash is gone. Unresolved writes stay held.", EmptyParametersSchema),
  PARKED_CHECK_ABSENT: catalogEntry("The target state was not found. The write stays held.", EmptyParametersSchema),
  PARKED_CHECK_AMBIGUOUS: catalogEntry("The target state is unclear. The write stays held.", EmptyParametersSchema),
  PARKED_CHECK_UNKNOWN: catalogEntry("The target state could not be determined. The write stays held.", EmptyParametersSchema),
  PARKED_CHECK_UNAVAILABLE: catalogEntry("This held write cannot be checked right now. It stays held.", EmptyParametersSchema),
  WRITE_RECOVERY_ACTIVITY_UNAVAILABLE: catalogEntry("The recovery check could not be recorded. The write stays held.", EmptyParametersSchema),
  PARKED_CHECK_OCCURRENCE_UNPROVED: catalogEntry("A matching state was found, but not tied to the original attempt. Write stays held.", EmptyParametersSchema),
  DOCUMENT_UNAVAILABLE: catalogEntry("The Kuali separation document could not be opened. Check the document number.", EmptyParametersSchema),
  CREDENTIAL_KEYCHAIN_UNAVAILABLE: catalogEntry("The system keychain is unavailable. Unlock it before opening Relay.", EmptyParametersSchema),
  CREDENTIAL_KEYCHAIN_MISSING: catalogEntry("This profile’s encryption key is missing from the keychain.", EmptyParametersSchema),
  CREDENTIAL_KEYCHAIN_MISMATCH: catalogEntry("The keychain key does not match this profile. Keep this installation.", EmptyParametersSchema),
  CREDENTIAL_KEYCHAIN_READ_ONLY: catalogEntry("Disposable copies can read the keychain only.", EmptyParametersSchema),
  CREDENTIAL_KEYCHAIN_UNCERTAIN: catalogEntry("The encryption key could not be confirmed. Keep this installation.", EmptyParametersSchema),
  CREDENTIAL_BUSY: catalogEntry("Credentials are in use by another operation.", EmptyParametersSchema),
  CREDENTIAL_CONFLICT: catalogEntry("Credentials changed. Reload their current state and try again.", EmptyParametersSchema),
  CREDENTIAL_UNCERTAIN: catalogEntry("The credential change could not be confirmed. Leave this profile as is.", EmptyParametersSchema),
  CREDENTIAL_UNAVAILABLE: catalogEntry("Credentials could not be read or saved safely.", EmptyParametersSchema),
  CREDENTIAL_CONVERSION_COUNTER_UNPROVED: catalogEntry("The saved Duo credential has no safe counter. Keep this profile stopped.", EmptyParametersSchema),
  CREDENTIAL_CONVERSION_REQUIRED: catalogEntry("Restart Relay to finish converting this profile’s credentials, then log in.", EmptyParametersSchema),
  CREDENTIAL_CONVERSION_UNSUPPORTED: catalogEntry("Relay cannot convert these credentials. Keep the original installation.", EmptyParametersSchema),
  CREDENTIAL_OPERATION_PENDING: catalogEntry("A credential operation is unfinished. Keep this profile stopped until it finishes.", EmptyParametersSchema),
  CREDENTIAL_ABANDONED_SIGNUP_HELD: catalogEntry("An unfinished sign-up may have left a used sign-in. Quit Relay, leave its data folder alone, and ask your Relay maintainer.", EmptyParametersSchema),
  CREDENTIAL_CREATE_KEY_MISSING: catalogEntry("A new credential has no keychain key. Keep this installation.", EmptyParametersSchema),
  CREDENTIAL_CONTEXT_REQUIRED: catalogEntry("This profile’s credentials are unavailable. Restart Relay to continue.", EmptyParametersSchema),
  CREDENTIAL_INITIALIZATION_RETAINED_DUO_KEY_MISMATCH: catalogEntry("A saved Duo copy uses another key. Keep the profile and key.", EmptyParametersSchema),
  RUNTIME_CUSTODY_UNCERTAIN: catalogEntry("Relay could not confirm everything closed. Keep this installation before restarting.", EmptyParametersSchema),
  PERSON_LOOKUP_CRM_RESULTS_CHANGED: catalogEntry(
    "The CRM search results changed before they were captured.",
    EmptyParametersSchema,
  ),
  BROWSER_SCREENSHOT_CAPTURE_FAILED: catalogEntry(
    "The browser screenshot could not be saved.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_READ_UNAVAILABLE: catalogEntry(
    "Relay could not check this run. Try again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_RERUN_UNAVAILABLE: catalogEntry(
    "Relay could not finish checking this run. Try again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_SCOPE_UNAVAILABLE: catalogEntry(
    "Workflow scopes could not be read.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_REPORT_INVALID: catalogEntry(
    "The last check of this run is out of date. Check again.",
    EmptyParametersSchema,
  ),
  SAMPLE_RUN_REFUSED: catalogEntry("Sample run: nothing runs.", EmptyParametersSchema),
  PREFLIGHT_EVIDENCE_EXPIRED: catalogEntry(
    "The last check of this run is out of date. Check again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_SETTINGS_RESTART_REQUIRED: catalogEntry(
    "Restart Relay before checking again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_SETTINGS_UNAVAILABLE: catalogEntry(
    "Settings are unavailable. Reload Settings before checking again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_IDENTITY_CHANGED: catalogEntry(
    "The checked run changed. Refresh Settings and check again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_RUNTIME_CHANGED: catalogEntry(
    "Relay’s state changed. Check readiness again.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_READ_FAILED: catalogEntry(
    "The readiness check could not be read.",
    EmptyParametersSchema,
  ),
  PREFLIGHT_CREDENTIAL_PRESENCE_UNAVAILABLE: catalogEntry(
    "Saved sign-ins could not be checked in Settings.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_MATCH_INPUT_MISSING_IDENTIFIERS: catalogEntry(
    "A date of birth or SSN is needed to match.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_NOT_FOUND: catalogEntry(
    "Person not found.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_MULTIPLE_MATCHES: catalogEntry(
    "Multiple people match; none was chosen.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_MATCH_MULTIPLE_MATCHES: catalogEntry(
    "Multiple UCPath people match; none was chosen.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_EMPLOYMENT_STATUS_UNDETERMINED: catalogEntry(
    "Employment status could not be determined.",
    EmptyParametersSchema,
  ),
  INCONSISTENT_INPUTS: catalogEntry(
    "The UCPath and CRM records are for different people.",
    EmptyParametersSchema,
  ),
  I9_CHECK_DATA_INVALID: catalogEntry(
    "I-9 check details are missing or inconsistent.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_UCPATH_SEARCH_FAILED: catalogEntry(
    "UCPath search failed.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_CRM_RECORD_IDENTITY_DRIFT: catalogEntry(
    "The selected CRM record changed.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_CRM_CHECK_FAILED: catalogEntry(
    "CRM check failed.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_CRM_DATES_CHECK_FAILED: catalogEntry(
    "CRM dates check failed.",
    EmptyParametersSchema,
  ),
  PERSON_LOOKUP_CRM_DATES_BINDING_INVALID: catalogEntry(
    "The CRM dates do not belong to this person.",
    EmptyParametersSchema,
  ),
});
