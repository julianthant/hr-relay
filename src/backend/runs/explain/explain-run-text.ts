import { z } from "zod";
import { idempotencyKeyDigestReference } from "../../../rules/redaction/redaction.js";
import { SignInRefusalSchema } from "../../../models/trust/failure.js";
import type { ExplainRunView } from "./explain-run.js";

function section(title: string, lines: readonly string[]): readonly string[] {
  return [`  ${title}`, ...(lines.length === 0 ? ["    (none)"] : lines.map((line) => `    ${line}`)), ""];
}

function shown<Value>(
  resource: Readonly<{ state: "absent"; reason: string }> | Readonly<{ state: "present"; value: Value }>,
  render: (value: Value) => string,
): string {
  return resource.state === "present" ? render(resource.value) : `— ${resource.reason}`;
}

function signInRefusalLines(refusal: z.infer<typeof SignInRefusalSchema>): string {
  const check = refusal.check === undefined
    ? `sign-in step ${refusal.step}`
    : `sign-in check ${refusal.step}: ${refusal.check}`;
  const page = refusal.pageOrigin === "not-read" ? "page not read"
    : refusal.pageOrigin === "unreadable" ? "page unreadable"
    : refusal.pageOrigin === "unlisted" ? "page not listed"
    : refusal.pagePath === undefined ? `page ${refusal.pageOrigin} (path not listed)`
    : `page ${refusal.pageOrigin}${refusal.pagePath}`;
  return `\n    ${check}\n    ${page}`;
}

export function renderExplainRun(view: ExplainRunView): string {
  const instances = Object.entries(view.resolvedInstance)
    .map(([system, instance]) => `${system}=${instance}`)
    .join(" ");
  return [
    `run ${view.runId}  trace ${view.traceId}  workflow ${view.workflowId}  attempt ${String(view.attempt)}`,
    "",
    ...section("state", [
      `${view.state}${view.pause === undefined ? "" : ` (${view.pause === "paused" ? "paused" : "pause requested"})`}${shown(view.outcome, (outcome) => ` → ${outcome}`)}`,
      `dryRun=${String(view.dryRun)}  instances: ${instances === "" ? "(none resolved)" : instances}`,
    ]),
    ...section("omitted steps", view.omittedSteps.map((step) =>
      `${step} — omitted at start; its nodes are operator-asserted or did not run`)),
    ...section("node timeline", view.timeline.map((entry) =>
      `${entry.nodeId.padEnd(22)} ${entry.disposition.padEnd(26)} ${entry.detail}`)),
    ...section("run-scoped debug events", view.debugEvents === undefined ? ["unavailable: timeline reader was not supplied"]
      : [...view.debugEvents.records.map(record => `${String(record.cursor)} ${record.occurredAt} ${JSON.stringify(record.payload)}`),
        `nextCursor=${String(view.debugEvents.nextCursor)} through=${String(view.debugEvents.through)} hasMore=${String(view.debugEvents.hasMore)}`]),
    ...section("checkpoint reuse", view.reuse.map((entry) =>
      `${entry.nodeId.padEnd(22)} ${entry.kind.padEnd(12)} age ${String(entry.ageMs)}ms of ${String(entry.freshnessLimitMs)}ms`)),
    ...section("subject bindings", view.subjectBindings.map((entry) => `${entry.verdict}: ${entry.reason}`)),
    ...section("failure", [shown(view.failure, (failure) =>
      `${failure.code} (${failure.writeState}) fingerprint ${failure.fingerprint}\n`
      + `    seen ${String(failure.sameFingerprintSeen)}× · ${failure.summary}\n`
      + `    causes: ${[...failure.causeCodes, ...failure.causeClasses].join(", ") || "(none)"}`
      + (failure.signInRefusal === undefined ? "" : signInRefusalLines(failure.signInRefusal)))]),
    ...section("last successful action", [shown(view.lastSuccessfulAction, (value) => value)]),
    ...section("open gate", [shown(view.openGate, (value) => value)]),
    ...section("open dependency", [shown(view.openDependency, (value) => value)]),
    ...section("command history", view.commandHistory.state === "present"
      ? view.commandHistory.entries
      : [`— ${view.commandHistory.reason}`]),
    ...section("notifications", [`— ${view.notifications.reason}`]),
    ...section("write intent / proof", view.writes.map((entry) =>
      `${entry.system} ${entry.status.padEnd(18)} ${entry.writeIntentId}\n`
      + `    ${idempotencyKeyDigestReference(entry.idempotencyKeyDigest)}\n`
      + `    ${entry.proof}`)),
    ...section("evidence receipt", [shown(view.receipt, (receipt) => [
      `${receipt.result} (confidence ${receipt.confidence}) · ${receipt.receiptId}`,
      ...receipt.verification.map((row) =>
        `    ${row.mandatory ? "[mandatory]" : "[optional] "} ${row.obligation.padEnd(40)} ${row.verdict}`),
      ...receipt.warnings.map((warning) => `    ! ${warning}`),
    ].join("\n"))]),
    ...section("next safe action", [view.nextSafeAction]),
  ].join("\n");
}
