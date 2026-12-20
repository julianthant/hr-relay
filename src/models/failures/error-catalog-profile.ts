import { catalogEntry, EmptyParametersSchema } from "./error-catalog-entry.js";

export function readyPeopleSentence(readyPeople: number): string {
  return `${String(readyPeople)} people are set up in this installation. Relay opens for only one.`;
}

export const PROFILE_ERRORS = Object.freeze({
  PROFILE_BROWSER_CLEANUP_UNPROVED: catalogEntry("Browser profile cleanup could not be confirmed.", EmptyParametersSchema),
  PROFILE_BROWSER_MEMBERSHIP_MISMATCH: catalogEntry("Saved browser profiles do not match the browser list.", EmptyParametersSchema),
  PROFILE_BROWSER_LAUNCH_UNCLOSED: catalogEntry("Closing the browser could not be confirmed.", EmptyParametersSchema),
  PROFILE_BROWSER_NATIVE_CUSTODY_RETAINED: catalogEntry("A browser cleanup is still unfinished.", EmptyParametersSchema),
  PROFILE_BROWSER_SESSION_AHEAD: catalogEntry("The browser session is newer than the profile.", EmptyParametersSchema),
  PROFILE_BROWSER_DIRECTORY_UNBOUND: catalogEntry("A saved browser profile has no matching record.", EmptyParametersSchema),
  DUO_SETUP_OPEN_FAILED: catalogEntry("The setup browser did not start. Select Reopen to try again.", EmptyParametersSchema),
  DUO_SETUP_STOP_FAILED: catalogEntry("The previous setup browser did not stop. Select Reopen to try again.", EmptyParametersSchema),
  DUO_SETUP_FILES_BUSY: catalogEntry("The setup browser’s files are in use. Select Reopen to check again.", EmptyParametersSchema),
  DUO_CREDENTIAL_BUSY: catalogEntry("Duo credentials are in use by another operation.", EmptyParametersSchema),
  DUO_CREDENTIAL_CONFLICT: catalogEntry("The Duo credential changed. Reload its current state and try again.", EmptyParametersSchema),
  DUO_CREDENTIAL_UNCERTAIN: catalogEntry("The Duo change could not be confirmed. Leave this profile as is.", EmptyParametersSchema),
  DUO_CREDENTIAL_UNAVAILABLE: catalogEntry("Duo credentials could not be read or saved safely.", EmptyParametersSchema),
  DUO_READY_CREDENTIAL_REQUIRED: catalogEntry("Duo isn't set up. Set it up in Settings.", EmptyParametersSchema),
  DUO_SIGNING_SOURCE_REQUIRED: catalogEntry("Relay couldn't access Duo setup. Check Settings.", EmptyParametersSchema),
  DUO_DISPOSABLE_PROFILE_CLONE: catalogEntry("This copied profile cannot sign in to Duo.", EmptyParametersSchema),
  PROFILE_BROWSER_ROOT_REFUSED: catalogEntry("Browser storage must sit inside the profile folder, with no links.", EmptyParametersSchema),
  PROFILE_FIRST_RUN_CHECK_UNAVAILABLE: catalogEntry(
    "The first startup check did not finish. Resume sign-in to retry.",
    EmptyParametersSchema,
  ),
  DUO_PROMPT_STALLED: catalogEntry(
    "The Duo prompt never cleared. Check Fast Duo is loaded and current.",
    EmptyParametersSchema,
  ),
  DUO_REFUSAL_UNPROVEN: catalogEntry(
    "The Duo prompt never cleared, and the reason could not be read.",
    EmptyParametersSchema,
  ),
  DUO_TERMINAL_REFUSAL: catalogEntry(
    "Duo refused the sign-in. Run again; if it repeats, check Fast Duo.",
    EmptyParametersSchema,
  ),
  PROFILE_NAME_REFUSED: catalogEntry(
    "Use a first and last name that each start with a letter.",
    EmptyParametersSchema,
  ),
  PROFILE_DISPLAY_NAME_REFUSED: catalogEntry(
    "Use a first and last name that each start with a letter.",
    EmptyParametersSchema,
  ),
  PROFILE_INITIALS_REFUSED: catalogEntry(
    "Initials must be 1 to 8 letters A to Z.",
    EmptyParametersSchema,
  ),
  PROFILE_SIGN_IN_REFUSED: catalogEntry(
    "That email and password did not match a profile on this computer.",
    EmptyParametersSchema,
  ),
  PROFILE_CREDENTIAL_CONVERSION_REQUIRED: catalogEntry(
    "This profile’s credentials must be fully replaced before sign-in can continue.",
    EmptyParametersSchema,
  ),
  PROFILE_MULTIPLE_PEOPLE: catalogEntry(
    "More than one person is set up in this installation. Relay opens for only one.",
    EmptyParametersSchema,
  ),
  PROFILE_OTHER_EMAIL: catalogEntry(
    "This email already has a profile here. Log in to continue.",
    EmptyParametersSchema,
  ),
  PROFILE_ALREADY_SET_UP: catalogEntry("Relay is already set up.", EmptyParametersSchema),
  PROFILE_ACCOUNT_DELETION_REFUSED: catalogEntry("Account deletion did not finish. Restart Relay to settle it.", EmptyParametersSchema),
  PROFILE_LOGOUT_BLOCKED: catalogEntry(
    "Log out waits until this profile’s work can stop.",
    EmptyParametersSchema,
  ),
  PROFILE_LOGOUT_INCOMPLETE: catalogEntry("A log out did not finish. Log in to that profile to finish it.", EmptyParametersSchema),
  PROFILE_STARTUP_CONVERSION_REFUSED: catalogEntry("This profile’s startup conversion did not finish. Restart Relay.", EmptyParametersSchema),
  PROFILE_CONNECTION_FAILED: catalogEntry("Could not connect to Relay. Check that it is running.", EmptyParametersSchema),
  PROFILE_AUTHORITY_UNAVAILABLE: catalogEntry("The profile is unavailable.", EmptyParametersSchema),
  PROFILE_SESSION_LOG_UNAVAILABLE: catalogEntry("The sign-in change could not be recorded, so it did not finish.", EmptyParametersSchema),
  PROFILE_AUTHORITY_CHANGED: catalogEntry("The profile changed. Reload it before continuing.", EmptyParametersSchema),
  PROFILE_RUNTIME_START_FAILED: catalogEntry(
    "You are signed in, but the dashboard did not open. Restart Relay.",
    EmptyParametersSchema,
  ),
  PROFILE_SESSION_STALE: catalogEntry(
    "This sign-in is no longer active. Sign in again.",
    EmptyParametersSchema,
  ),
  PROFILE_LOGOUT_INVENTORY_BLOCKED: catalogEntry(
    "Saved work sign-in was removed, but a backup still has a copy.",
    EmptyParametersSchema,
  ),
  PROFILE_CURRENT_PASSWORD_REFUSED: catalogEntry(
    "The current password was not accepted. Nothing was changed.",
    EmptyParametersSchema,
  ),
  PROFILE_USERNAME_TAKEN: catalogEntry(
    "Another profile on this computer already uses that email. Nothing was changed.",
    EmptyParametersSchema,
  ),
  PROFILE_USERNAME_REFUSED: catalogEntry(
    "Enter a different @ucsd.edu email with no spaces. Nothing was changed.",
    EmptyParametersSchema,
  ),
  PROFILE_DETAILS_CHANGE_UNKNOWN: catalogEntry(
    "Save unconfirmed. Check the saved value. Leave it if right.",
    EmptyParametersSchema,
  ),
  PROFILE_LOGIN_CHANGE_UNKNOWN: catalogEntry(
    "Your sign-in change may not have saved. Try the new login, then old.",
    EmptyParametersSchema,
  ),
  PROFILE_LOGIN_CHANGE_BUSY: catalogEntry(
    "Another save was running, so your sign-in was not changed. Try again.",
    EmptyParametersSchema,
  ),
  PROFILE_DUO_REENROL_OPEN: catalogEntry(
    "Duo setup is still open for this profile. Finish or cancel it.",
    EmptyParametersSchema,
  ),
  PROFILE_DUO_REENROL_BUSY: catalogEntry(
    "The new Duo setup can only switch in while idle. Try later.",
    EmptyParametersSchema,
  ),
  PROFILE_DUO_REENROL_REFUSED: catalogEntry(
    "The new Duo setup no longer matches the saved devices. Start again.",
    EmptyParametersSchema,
  ),
  PROFILE_DUO_REENROL_UNCERTAIN: catalogEntry(
    "The Duo switch may not have finished. If the profile stays closed, restart Relay.",
    EmptyParametersSchema,
  ),
  PROFILE_FLAT_STORE_MIGRATION_FAILED: catalogEntry("The old backup could not be verified. Startup stopped; data is kept.", EmptyParametersSchema),
  PROFILE_SIGN_UP_OTHER_SIGNED_IN: catalogEntry(
    "Another profile is signed in. Log it out first.",
    EmptyParametersSchema,
  ),
  PROFILE_TRANSITION_BLOCKED: catalogEntry(
    "Sign in waits until the other profile logs out.",
    EmptyParametersSchema,
  ),
  PROFILE_RESTORE_BROWSER_CUSTODY_UNPROVED: catalogEntry(
    "The damaged profile’s browser may not have closed. Restore needs macOS and unchanged browser folders.",
    EmptyParametersSchema,
  ),
  PROFILE_RESTORE_ADMISSION_REQUIRED: catalogEntry(
    "Log out cannot finish until the restore accepts the erasure record.",
    EmptyParametersSchema,
  ),
});
