import { z } from "zod";
import type { CommandActionSchema, CommandRequest } from "./commands.js";

export const CommandEffectClassSchema = z.enum([
  "read",
  "local-write",
  "destructive",
  "external-submit",
]);
export type CommandEffectClass = z.infer<typeof CommandEffectClassSchema>;

// destructive and external-submit both ask before submits, so neither is a weaker label.
const COMMAND_EFFECT_STRENGTH = {
  read: 0,
  "local-write": 1,
  destructive: 2,
  "external-submit": 2,
} as const satisfies Record<CommandEffectClass, number>;

export function commandEffectIsWeaker(stated: CommandEffectClass, actual: CommandEffectClass): boolean {
  return COMMAND_EFFECT_STRENGTH[stated] < COMMAND_EFFECT_STRENGTH[actual];
}

export const COMMAND_EFFECT_BY_ACTION = {
  "add-ocr-record": "local-write", "correct-ocr-record": "local-write", "discard-ocr-record": "local-write", "restore-ocr-record": "local-write",
  "pause-all": "local-write",
  "pause-all-and-quit": "destructive",
  "check-parked-write": "local-write",
  "set-assistant-model-preference": "local-write",
  "annotate-failure": "local-write",
  "set-batch-grouping": "local-write",
  "start-run": "external-submit",
  "inspect-intake": "local-write",
  "confirm-intake-mapping": "local-write",
  "correct-intake-row": "local-write",
  "exclude-intake-row": "local-write",
  "validate-intake": "local-write",
  "enqueue-intake-manifest": "external-submit",
  "plan-worker-count": "destructive",
  "spawn-worker": "external-submit",
  "stop-worker": "destructive",
  "remove-worker": "destructive",
  "retry-worker": "external-submit",
  "pause-worker": "local-write",
  "resume-worker": "external-submit",
  "refresh-browser": "local-write",
  "reopen-browser": "local-write",
  "apply-settings": "local-write",
  "apply-protected-settings": "destructive",
  pause: "local-write",
  resume: "external-submit",
  retry: "external-submit",
  "recover-run": "external-submit",
  cancel: "destructive",
  bump: "local-write",
  rename: "local-write",
  delete: "destructive",
  "recheck-write": "external-submit",
  "resolve-write-absent": "external-submit",
  "fail-read-back": "destructive",
  "resolve-workbook-row": "local-write",
  "resolve-workbook-reference-row": "external-submit",
  "resolve-gate": "external-submit",
  "notification-read": "local-write",
  "notification-unread": "local-write",
  "notification-snooze": "local-write",
  "notification-unsnooze": "local-write",
  "notification-read-all": "local-write", "notification-unread-all": "local-write", "notification-snooze-all": "local-write", "notification-unsnooze-all": "local-write",
  "notification-clear": "local-write",
} as const satisfies Record<z.infer<typeof CommandActionSchema>, CommandEffectClass>;

export const COMMAND_ASSISTANT_METADATA = {
  "add-ocr-record": "Add an operator-authored OCR review record", "correct-ocr-record": "Correct a retained OCR review record", "discard-ocr-record": "Discard an OCR review record", "restore-ocr-record": "Restore a discarded OCR review record",
  "pause-all": "Pause current work",
  "pause-all-and-quit": "Pause current work and quit after explicit confirmation",
  "check-parked-write": "Read target state while keeping an uncertain write held",
  "set-assistant-model-preference": "Persist the selected profile model preference",
  "annotate-failure": "Resolve a recorded failure",
  "set-batch-grouping": "Change queue grouping",
  "start-run": "Start an approved workflow plan",
  "inspect-intake": "Inspect an imported document",
  "confirm-intake-mapping": "Confirm document mapping",
  "correct-intake-row": "Correct an imported row",
  "exclude-intake-row": "Exclude an imported row",
  "validate-intake": "Validate imported data",
  "enqueue-intake-manifest": "Queue validated imported data",
  "plan-worker-count": "Plan worker capacity",
  "spawn-worker": "Start an owned worker",
  "stop-worker": "Stop an owned worker",
  "remove-worker": "Remove a stopped worker",
  "retry-worker": "Retry an eligible worker",
  "pause-worker": "Pause an owned worker",
  "resume-worker": "Resume an owned worker",
  "refresh-browser": "Refresh an owned browser",
  "reopen-browser": "Reopen an owned browser",
  "apply-settings": "Save ordinary settings",
  "apply-protected-settings": "Save protected settings through operator entry",
  pause: "Pause a run after its current step",
  resume: "Continue a paused run",
  retry: "Resume an eligible run",
  "recover-run": "Recover authenticated completed steps from a failed or interrupted run",
  cancel: "Cancel an eligible run",
  bump: "Change run priority",
  rename: "Rename a run",
  delete: "Delete a terminal run",
  "recheck-write": "Check a parked write again",
  "resolve-write-absent": "Resolve a write with verified absence",
  "fail-read-back": "End a run after its read-back failed",
  "resolve-workbook-row": "Choose a live row for a held workbook change",
  "resolve-workbook-reference-row": "Choose a live reference row for a held run",
  "resolve-gate": "Resolve an operator gate",
  "notification-read": "Mark a notification read",
  "notification-unread": "Mark a notification unread",
  "notification-snooze": "Snooze a notification",
  "notification-unsnooze": "Unsnooze a notification",
  "notification-read-all": "Mark current unread notifications read",
  "notification-unread-all": "Mark current read notifications unread",
  "notification-snooze-all": "Snooze current notifications",
  "notification-unsnooze-all": "Unsnooze current notifications",
  "notification-clear": "Clear notifications",
} as const satisfies Record<z.infer<typeof CommandActionSchema>, string>;
// A dry enqueue still journals local runs.
export function commandEffectClass(command: CommandRequest): CommandEffectClass {
  const declared = COMMAND_EFFECT_BY_ACTION[command.type];
  if (command.type === "enqueue-intake-manifest" && command.payload.dryRun && commandEffectIsWeaker("local-write", declared)) {
    return "local-write";
  }
  return declared;
}
