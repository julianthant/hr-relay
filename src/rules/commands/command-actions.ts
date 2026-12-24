import { deepFreeze } from "../validation/immutability.js";
import { z } from "zod";
import { WorkerPauseCommandKindSchema, WorkerRemovalCommandKindSchema } from "./families/worker.js";
import { OcrRecordToggleCommandKindSchema } from "./families/ocr-review.js";
import { BasicRunCommandKindSchema } from "../../models/run/lifecycle-command.js";
import { WorkerBrowserCommandKindSchema } from "../../models/run/worker-control.js";
import { CollectionNotificationCommandKindSchema, SingleNotificationCommandKindSchema } from "../../models/notifications/notification-vocabulary.js";

export const CommandFamilySchema = z.enum([
  "ocr-review",
  "application",
  "assistant-model-preference",
  "failure-resolution",
  "workflow-batch",
  "start",
  "intake",
  "worker-browser",
  "settings",
  "run",
  "gate",
  "notification",
]);

export const CommandActionSchema = z.enum([
  "correct-ocr-record", ...OcrRecordToggleCommandKindSchema.options, "add-ocr-record",
  "pause-all",
  "pause-all-and-quit",
  "check-parked-write",
  "set-assistant-model-preference",
  "annotate-failure",
  "set-batch-grouping",
  "start-run",
  "inspect-intake",
  "confirm-intake-mapping",
  "correct-intake-row",
  "exclude-intake-row",
  "validate-intake",
  "enqueue-intake-manifest",
  "plan-worker-count",
  "spawn-worker",
  "stop-worker",
  ...WorkerRemovalCommandKindSchema.options,
  ...WorkerPauseCommandKindSchema.options,
  ...WorkerBrowserCommandKindSchema.options,
  "apply-settings",
  "apply-protected-settings",
  ...BasicRunCommandKindSchema.options,
  "recover-run",
  "rename",
  "delete",
  "recheck-write",
  "resolve-write-absent",
  "fail-read-back",
  "resolve-workbook-row",
  "resolve-workbook-reference-row",
  "resolve-gate",
  ...SingleNotificationCommandKindSchema.options,
  ...CollectionNotificationCommandKindSchema.options,
  "notification-clear",
  "notification-read-listed",
]);

export const COMMAND_ACTIONS_BY_FAMILY = deepFreeze({
  "ocr-review": ["correct-ocr-record", "discard-ocr-record", "restore-ocr-record", "add-ocr-record"],
  application: ["pause-all", "pause-all-and-quit"],
  "assistant-model-preference": ["set-assistant-model-preference"],
  "failure-resolution": ["annotate-failure"],
  "workflow-batch": ["set-batch-grouping"],
  start: ["start-run"],
  intake: ["inspect-intake", "confirm-intake-mapping", "correct-intake-row", "exclude-intake-row", "validate-intake", "enqueue-intake-manifest"],
  "worker-browser": ["plan-worker-count", "spawn-worker", "stop-worker", "remove-worker", "retry-worker", "pause-worker", "resume-worker", "refresh-browser", "reopen-browser", "check-parked-write"],
  settings: ["apply-settings", "apply-protected-settings"],
  run: ["retry", "recover-run", "pause", "resume", "cancel", "bump", "rename", "delete", "recheck-write", "resolve-write-absent", "fail-read-back", "resolve-workbook-row", "resolve-workbook-reference-row"],
  gate: ["resolve-gate"],
  notification: ["notification-read", "notification-unread", "notification-snooze", "notification-unsnooze", "notification-read-all", "notification-unread-all", "notification-snooze-all", "notification-unsnooze-all", "notification-clear", "notification-read-listed"],
} as const satisfies Record<z.infer<typeof CommandFamilySchema>, readonly z.infer<typeof CommandActionSchema>[]>);
