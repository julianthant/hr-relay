import { publicWriteTarget } from "../../commands/write-command-target.js";
import type { ParkedWriteCheckTarget } from "../../../../rules/commands/commands.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { BATCH_STOPPED_HINT, MARK_READ_BACK_FAILED, SAVED_ANSWER_HINT, SAVED_STAYS_PARKED_HINT, savedRecordSystem } from "../../decisions/decision-catalog.js";
import { parkedPermissions } from "./parked-write.js";
import { READ_BACK_CHECK_KEY, SAVED_ANSWER_KEY } from "./parked-write-decision.js";

function parkedWriteActions(
  authority: RunRecord,
  intent: Extract<WriteIntentRecord, { status: "parked" }>,
  { canFileAgain, needsQueuedCheck, savedStaysParked, batchStopped }: Omit<ReturnType<typeof parkedPermissions>, "readBack"> & { needsQueuedCheck: boolean },
): unknown[] {
  const writeTarget = publicWriteTarget({ writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
    writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest, occurrenceKeyDigest: intent.idempotencyKeyDigest });
  const recheck = {
    key: "recheck-write",
    label: "Check again",
    detail: "Files nothing.",
    intent: "warning",
    icon: "resolve",
    placement: ["banner", "footer"],
    kind: "command",
    command: "recheck-write",
    expectedVersion: authority.version,
    confirm: {
      title: "Check the target system again",
      body: `Reads ${intent.system}; submits nothing.`,
      confirmLabel: "Check again",
      tone: "neutral",
    },
    writeTarget,
  };
  if (intent.taskId === "servicenow/submit-inquiry") {
    const fail = resolutionActions(authority, intent, writeTarget, { canFileAgain: false, batchStopped });
    if (savedStaysParked || authority.lifecycle.state === "terminal") return fail;
    return [{ ...recheck, key: SAVED_ANSWER_KEY, label: "The ticket and PDF are there", detail: "Checked by staff",
      placement: ["review"], confirmsSaved: true, confirm: { title: "Record your ServiceNow check?",
        body: "Confirm that you opened the PDF on this ticket and checked it against the approved document.",
        confirmLabel: "Record my check", tone: "neutral" } }, ...fail];
  }
  return [
    recheck,
    { ...recheck, key: SAVED_ANSWER_KEY, label: "Saved", detail: savedStaysParked ? SAVED_STAYS_PARKED_HINT : SAVED_ANSWER_HINT, placement: ["review"], confirmsSaved: true,
      confirm: { title: "Confirm the write saved", body: savedStaysParked ? `Submits nothing. ${SAVED_STAYS_PARKED_HINT}`
          : `Relay reads ${intent.system}; submits nothing. It records your confirmation only if one record matches.`,
        confirmLabel: "It saved", tone: "neutral" } },
    ...(needsQueuedCheck ? [{ ...recheck, key: READ_BACK_CHECK_KEY, placement: ["review"] }] : []),
    ...resolutionActions(authority, intent, writeTarget, { canFileAgain, batchStopped }),
  ];
}

function resolutionActions(authority: RunRecord, intent: Extract<WriteIntentRecord, { status: "parked" }>,
  writeTarget: ReturnType<typeof publicWriteTarget>, { canFileAgain, batchStopped }: { canFileAgain: boolean; batchStopped: boolean }) {
  return [
    ...(canFileAgain ? [{
      key: "resolve-write-absent",
      label: "I confirmed it is NOT there",
      detail: authority.lifecycle.state === "terminal" ? "Relay checks the save without restarting this run." : batchStopped ? BATCH_STOPPED_HINT : "Relay checks the system before filing again.",
      intent: "primary",
      icon: "resolve",
      placement: ["banner", "footer"],
      kind: "command",
      command: "resolve-write-absent",
      expectedVersion: authority.version,
      confirm: {
        title: "Confirm the transaction is absent",
        body: authority.lifecycle.state === "terminal" ? "Relay checks again without submitting. A later run may save the record if it is absent."
          : batchStopped ? `Relay reads ${intent.system} again. ${BATCH_STOPPED_HINT}` : `Relay reads ${intent.system} again and files only if the write is absent.`,
        confirmLabel: "It is not there",
        tone: "destructive",
      },
      writeTarget,
    }] : []),
    ...(authority.lifecycle.state === "terminal" ? [] : [{
      key: "fail-read-back",
      label: MARK_READ_BACK_FAILED.label,
      intent: "destructive",
      icon: "resolve",
      placement: ["review"],
      kind: "command",
      command: "fail-read-back",
      expectedVersion: authority.version,
      confirm: {
        title: "Mark the run as failed",
        body: `Ends the run as failed. Relay cannot save this record again, so finish it in ${savedRecordSystem(intent.taskId)}.`,
        confirmLabel: MARK_READ_BACK_FAILED.label,
        tone: "destructive",
      },
      writeTarget,
    }]),
  ];
}

export function parkedWriteActionsWithCheck(
  authority: RunRecord,
  intent: Extract<WriteIntentRecord, { status: "parked" }>,
  check: { state: "available"; target: ParkedWriteCheckTarget } | { state: "unavailable"; code: "PARKED_CHECK_UNAVAILABLE" },
  { canFileAgain, readBack, savedStaysParked, batchStopped }: ReturnType<typeof parkedPermissions>,
): unknown[] {
  const serveHeldCheck = intent.taskId === "ucpath/create-termination" && check.state === "available";
  return [...parkedWriteActions(authority, intent, { canFileAgain, savedStaysParked, batchStopped, needsQueuedCheck: readBack && !serveHeldCheck }), ...(!serveHeldCheck ? [] : [{
      key: "check-parked-write", label: "Check again", detail: "Files nothing.",
      intent: "warning", icon: "resolve", placement: ["review"], kind: "command", command: "check-parked-write",
      expectedVersion: authority.version, checkTarget: check.target,
      writeTarget: publicWriteTarget({ writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId,
        bindingProofDigest: intent.bindingProofDigest, occurrenceKeyDigest: intent.idempotencyKeyDigest }),
      confirm: { title: "Read UCPath transaction findings", body: "Submits nothing; the write stays parked.",
        confirmLabel: "Check again", tone: "neutral" },
    }])];
}

