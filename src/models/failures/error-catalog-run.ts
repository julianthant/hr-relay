import { catalogEntry, EmptyParametersSchema } from "./error-catalog-entry.js";

export const RUN_ERRORS = Object.freeze({
  RUN_CANCEL_SAVE_UNRESOLVED: catalogEntry("Relay cannot stop this run while its save is unresolved.", EmptyParametersSchema),
  RUN_CONTINUATION_REFUSED: catalogEntry("Saved steps could not be verified for recovery, so none were reused.", EmptyParametersSchema),
  RUN_DELEGATION_TARGET_ACTIVE: catalogEntry("Another open run for this person blocks this step. Cancel that run, then retry.", EmptyParametersSchema),
  RUN_CRASH_RESOURCES_RELEASED: catalogEntry("Resources held by an interrupted worker were released.", EmptyParametersSchema),
  RUN_INTERRUPTED_BY_CRASH: catalogEntry("A crash ended this run.", EmptyParametersSchema),
  RUN_READ_BACK_FAILED: catalogEntry("The run was marked as failed. The write remains unresolved.", EmptyParametersSchema),
  RUN_CRASH_WRITE_UNRESOLVED: catalogEntry("A crash interrupted this run mid-write. The write stays held.", EmptyParametersSchema),
  RUN_CRASH_BEFORE_SAVE: catalogEntry("Relay was interrupted before a new save started. Answer again to check it.", EmptyParametersSchema),
  RUN_STOPPED_WRITE_RECOVERY_UNPROVED: catalogEntry(
    "A stopped run still has a save with an unknown result. Relay could not restore the answer controls. The save remains blocked.",
    EmptyParametersSchema,
  ),
  RUN_SIGN_IN_HOLD_CANCELLED: catalogEntry("A member's sign-in failed and no worker was left, so this run never started.", EmptyParametersSchema),
  RUN_STALE_QUEUE_CANCELLED: catalogEntry("This run was queued on an earlier day and never started.", EmptyParametersSchema),
  RUN_LOGOUT_CANCELLED: catalogEntry("This run was cancelled when the profile logged out.", EmptyParametersSchema),
  RUN_LOG_DISPLAY_VALUE_UNMAPPED: catalogEntry(
    "A saved value has no display text. Update the workflow first.",
    EmptyParametersSchema,
  ),
  RUN_DELETE_SAVE_UNRESOLVED: catalogEntry("A save linked to this run is still unresolved. Resolve that save first.", EmptyParametersSchema),
  RUN_START_FAILED: catalogEntry("Relay could not start this work. No run was created.", EmptyParametersSchema),
  RUN_START_PLAN_EXPIRED: catalogEntry(
    "This plan expired. Review a fresh plan before starting.",
    EmptyParametersSchema,
  ),
  RUN_START_ITEM_RAN_AGAIN: catalogEntry(
    "This item ran again after you reviewed the plan. Review a fresh plan before starting.",
    EmptyParametersSchema,
  ),
  RUN_START_RESTART_REQUIRED: catalogEntry("Restart Relay before starting this run.", EmptyParametersSchema),
  RUN_START_READINESS_BLOCKED: catalogEntry(
    "Readiness checks failed. Review Settings before starting.",
    EmptyParametersSchema,
  ),
  RUN_START_READINESS_UNAVAILABLE: catalogEntry(
    "Readiness could not be checked. Try Start again.",
    EmptyParametersSchema,
  ),
  RUN_START_READINESS_CHANGED: catalogEntry(
    "Readiness changed during the check. Review the plan and start again.",
    EmptyParametersSchema,
  ),
  RUN_READ_UNAVAILABLE: catalogEntry(
    "This run could not load. Reload the page.",
    EmptyParametersSchema,
  ),
  RUN_RESUME_AWAITS_RETRIED_MEMBERS: catalogEntry(
    "Retried members are still running. Resume when they finish.",
    EmptyParametersSchema,
  ),
  WORKER_CRASHED: catalogEntry(
    "crashed",
    EmptyParametersSchema,
  ),
  WORKER_START_FAILED: catalogEntry(
    "The worker could not be started.",
    EmptyParametersSchema,
  ),
  WORKER_START_TIMED_OUT: catalogEntry(
    "The worker was not ready in time and was stopped. Retry it.",
    EmptyParametersSchema,
  ),
  WORKER_REQUEST_TIMED_OUT: catalogEntry(
    "The worker did not answer in time. Nothing was retried.",
    EmptyParametersSchema,
  ),
  WORKER_EXITED: catalogEntry(
    "The worker stopped before it answered. Nothing was retried.",
    EmptyParametersSchema,
  ),
  WORKER_LOG_CHANNEL_FAILED: catalogEntry(
    "The worker could not deliver its logs. Check the run's recorded result before retrying.",
    EmptyParametersSchema,
  ),
  WORKER_EXIT_SETTLEMENT_FAILED: catalogEntry(
    "A stopped worker’s runs could not be settled, so it cannot start.",
    EmptyParametersSchema,
  ),
  WORKER_EXIT_UNOBSERVED: catalogEntry(
    "A worker did not exit when stopped. Quit Relay and wait.",
    EmptyParametersSchema,
  ),
  WORKER_ALREADY_RUNNING: catalogEntry(
    "This worker is already running.",
    EmptyParametersSchema,
  ),
  WORKER_TARGET_STALE: catalogEntry(
    "The worker changed since this loaded. Refresh and try again.",
    EmptyParametersSchema,
  ),
  WORKER_PAUSE_SETTLING: catalogEntry(
    "This worker is still pausing its run. Check Logs for unknown writes.",
    EmptyParametersSchema,
  ),
  WORKER_BUSY: catalogEntry(
    "The worker is busy. Try again when it is idle.",
    EmptyParametersSchema,
  ),
  WORKER_REMOVAL_CHILD_CLOSE_UNPROVED: catalogEntry(
    "The worker may not have closed, so it and its profiles stay.",
    EmptyParametersSchema,
  ),
  WORKER_REQUEST_EXPIRED: catalogEntry(
    "The worker request expired before it started. Nothing was done.",
    EmptyParametersSchema,
  ),
  WORKER_IPC_PROTOCOL_INVALID: catalogEntry(
    "A worker sent a bad message and was stopped.",
    EmptyParametersSchema,
  ),
  WORKER_IDENTITY_MISMATCH: catalogEntry(
    "A worker reported a different person or sign-in and was stopped.",
    EmptyParametersSchema,
  ),
  RUN_QUEUED_WORKER_UNAVAILABLE: catalogEntry(
    "Your run is queued, but its worker did not start. Don’t start it again.",
    EmptyParametersSchema,
  ),
});
