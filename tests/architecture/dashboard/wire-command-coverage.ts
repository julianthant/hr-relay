import { PositiveIntSchema } from "../../../src/rules/identity/ids.js";
import { composeCommandRequest } from "../../../src/dashboard/app/commands/command-dispatch.js";
import assert from "node:assert/strict";
import { queueRowActions } from "../../../src/backend/runs/projections/queue-row-actions.js";
import { QueueStatusSchema } from "../../../src/models/dashboard/projection.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { uuidOf } from "../../support/helpers/backend/dashboard-harness.js";
import { PARK_INSTANT } from "./wire-section-census.js";

export function projectedRowCommands(): ReadonlySet<string> {
  const commands = new Set<string>();
  function collect(actions: ReturnType<typeof queueRowActions>): void {
    for (const action of actions) if (action.kind === "command") commands.add(action.command);
  }
  for (const status of QueueStatusSchema.options) {
    for (const isMember of [false, true]) {
      const controls = status === "running" ? [undefined, { state: "running", command: "pause", expectedVersion: PositiveIntSchema.parse(1) }, { state: "paused", command: "resume", expectedVersion: PositiveIntSchema.parse(1) }] as const : [undefined];
      for (const pauseControl of controls) {
        const actions = queueRowActions(STANDARD_WORKFLOW_ACTIONS, {
          ...(pauseControl === undefined ? {} : { pauseControl }),
          status,
          ...(status === "failed" ? { recoverySource: "failed" as const } : {}),
          rowRevision: 1,
          dryRun: false,
          isChild: false,
          parkedWrite: false,
          memberCount: 0,
          isMember,
          named: false,
          hasReviewPanel: false,
        });
        collect(actions);
      }
    }
  }
  return commands;
}

export const RETAINED_UNPROJECTED_ACTIONS = new Set(["retry"]);

const KERNEL_ONLY_COMMANDS: Readonly<Record<string, string>> = {
  "pause-all": "application toolbar targets exact global membership, not a run row",
  "pause-all-and-quit": "application quit dialog targets exact global membership, not a run row",
  "annotate-failure": "failure resolution targets an exact failure/version and uses the resolution command payload, not a generic run action descriptor",
  "set-batch-grouping": "queue batch controls target batch presentation, not an executable run row",
  "start-run": "the Start surface composes a start plan; there is no run row to hang it off yet",
  "plan-worker-count": "worker-browser commands target the worker pool, not a run row",
  "spawn-worker": "worker-browser commands target the worker pool, not a run row",
  "stop-worker": "worker-browser commands target the worker pool, not a run row",
  "remove-worker": "worker-browser commands target the worker pool, not a run row",
  "retry-worker": "worker-browser commands target the worker pool, not a run row",
  "pause-worker": "worker-browser commands target the worker pool, not a run row",
  "resume-worker": "worker-browser commands target the worker pool, not a run row",
  "refresh-browser": "worker-browser commands target the worker pool, not a run row",
  "reopen-browser": "worker-browser commands target the worker pool, not a run row",
  "apply-settings": "the Settings surface owns the whole payload; a row control cannot express it",
  "apply-protected-settings": "the Settings surface owns its write-only protected payload; row actions cannot express it",
  "inspect-intake": "the intake surface drives the whole session; its targets are intake sessions, not runs",
  "confirm-intake-mapping": "intake session target, not a run row",
  "correct-intake-row": "intake session target, not a run row",
  "exclude-intake-row": "intake session target, not a run row",
  "validate-intake": "intake session target, not a run row",
  "enqueue-intake-manifest": "intake session target, not a run row",
  "add-ocr-record": "the served OCR editor creates a record at an exact review revision with original page bindings through the typed review client",
  "correct-ocr-record": "the served OCR editor targets an exact record/review revision and complete corrected fields through the typed review client",
  "discard-ocr-record": "the served OCR editor excludes an exact record/review revision through the typed review client",
  "restore-ocr-record": "the served OCR editor restores an exact record/review revision through the typed review client",
  "notification-read": "the inbox targets a notification row; the bell owns these three",
  "notification-unread": "notification target, not a run row",
  "notification-snooze": "notification target, not a run row",
  "notification-unsnooze": "notification target, not a run row",
  "notification-read-all": "complete actor inbox target, not a run row",
  "notification-unread-all": "complete actor inbox target, not a run row",
  "notification-snooze-all": "complete actor inbox target, not a run row",
  "notification-unsnooze-all": "complete actor inbox target, not a run row",
  "notification-clear": "named notification rows, not a run row",
  "notification-read-listed": "named notification rows, not a run row",

  "set-assistant-model-preference": "the assistant surface owns the model choice; no run row can express it",
};

export function commandProblems(actionKeys: readonly string[], kernelTypes: readonly string[]): string[] {
  const problems: string[] = [];
  for (const key of actionKeys) {
    if (key === "archive") {
      assert.deepEqual(composeCommandRequest({ kind: "command", key: "archive", command: "archive", label: "Archive",
        icon: "archive", intent: "primary", placement: ["menu"], expectedVersion: 1 }, { runId: uuidOf(1), expectedVersion: 1 },
      { actorId: "local-operator", source: "queue", commandId: uuidOf(2), requestedAt: PARK_INSTANT }),
      { state: "refused", reason: "Archive page removed" });
      continue;
    }
    if (!kernelTypes.includes(key)) {
      problems.push(
        `ActionCommandKeySchema names "${key}", which the kernel does not accept — a served `
        + "control that 422s on click is worse than an absent one",
      );
    }
    if (Object.hasOwn(KERNEL_ONLY_COMMANDS, key)) {
      problems.push(
        `"${key}" is both a served action key and listed as kernel-internal; one of the two is stale`,
      );
    }
  }
  for (const type of kernelTypes) {
    if (actionKeys.includes(type)) continue;
    if (!Object.hasOwn(KERNEL_ONLY_COMMANDS, type)) {
      problems.push(
        `the kernel accepts "${type}" but no action descriptor may name it and KERNEL_ONLY_COMMANDS `
        + "gives no reason; add it to ActionCommandKeySchema or record why it is kernel-internal",
      );
    }
  }
  for (const type of Object.keys(KERNEL_ONLY_COMMANDS)) {
    if (!kernelTypes.includes(type)) {
      problems.push(`KERNEL_ONLY_COMMANDS exempts "${type}", which the kernel no longer accepts`);
    }
  }
  return problems;
}
