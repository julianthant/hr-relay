import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { NotificationRecordSchema } from "../../../../src/models/notifications/notifications.js";
import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../../src/models/trust/evidence.js";
import { CURRENT_DIAGNOSTIC_SAFETY_VERSION, FailureRecordSchema, type FailureRecord } from "../../../../src/models/trust/failure.js";
import { HASH_A, HASH_B, NOW } from "../../fixtures/phase1c-contract-fixtures.js";

import { uuidOf, traceOf } from "./dashboard-run-seeds.js";
import type { NotificationRecord } from "./dashboard-authority.js";
export function failureRecordOf(input: Readonly<{
  seed: number;
  code: string;
  transient?: boolean;
  workflow?: string;
}>): FailureRecord {
  const transient = input.transient ?? false;
  return FailureRecordSchema.parse({
    diagnosticSafetyVersion: CURRENT_DIAGNOSTIC_SAFETY_VERSION,
    failureId: uuidOf(input.seed + 9000),
    fingerprint: "ab".repeat(32),
    runId: uuidOf(input.seed),
    traceId: traceOf(input.seed),
    attempt: 1,
    workflowId: input.workflow ?? "person-lookup",
    code: input.code,
    summary: `seeded ${input.code} for run ${String(input.seed)}`,
    transient,
    writeState: "not-attempted",
    causeChain: [{ code: input.code, summary: `seeded ${input.code}`, role: "primary", transient }],
    remediation: [{ kind: "operator-action", message: "seeded remediation" }],
    occurredAt: NOW,
  });
}

export function receiptWithWarningsOf(input: Readonly<{
  seed: number;
  summaries: readonly string[];
  workflow?: string;
  descriptorFingerprint?: string;
  configFingerprint?: string;
}>): RunEvidenceReceipt {
  return RunEvidenceReceiptSchema.parse({
    composition: 5,
    receiptId: uuidOf(input.seed + 7000),
    runId: uuidOf(input.seed),
    traceId: traceOf(input.seed),
    workflowId: input.workflow ?? "person-lookup",
    attempt: 1,
    generatedAt: NOW,
    descriptorFingerprint: input.descriptorFingerprint ?? HASH_A,
    configFingerprint: input.configFingerprint ?? HASH_B,
    retryOf: { state: "absent" },
    failure: { state: "absent" },
    input: [],
    observations: [],
    decisions: [],
    actions: [],
    verification: [],
    output: [],
    reuse: [],
    warnings: input.summaries.map((summary, index) => ({
      id: uuidOf(input.seed + 7100 + index),
      code: "REPLAYED_FACT_OLDER_THAN_FRESHNESS_LIMIT",
      summary,
      loadBearing: false,
      evidence: [],
    })),
    confidence: "partial",
    result: "done-with-warnings",
  });
}

export function receiptWithOutputOf(input: Readonly<{
  seed: number;
  outputs: readonly { field: string; value: unknown; redact?: "drop" }[];
  workflow?: string;
}>): RunEvidenceReceipt {
  return RunEvidenceReceiptSchema.parse({
    ...cleanReceiptOf(input),
    output: input.outputs.map((entry, index) => ({
      id: uuidOf(input.seed + 7200 + index),
      field: entry.field,
      mandatory: true,
      source: { kind: "system", taskId: "ucpath/search-person-org", observedAt: NOW },
      state: "satisfied",
      value: entry.redact === "drop"
        ? { key: entry.field, state: "redacted", classification: "sensitive-hr", transform: "drop" }
        : { key: entry.field, state: "allowed", classification: "safe-diagnostic", transform: "allow", value: entry.value },
    })),
  });
}

export function cleanReceiptOf(input: Readonly<{ seed: number; workflow?: string }>): RunEvidenceReceipt {
  return RunEvidenceReceiptSchema.parse({
    ...receiptWithWarningsOf({ ...input, summaries: ["placeholder"] }),
    warnings: [],
    confidence: "verified",
    result: "verified-done",
  });
}

export function notificationRecordOf(input: Readonly<{
  seed: number;
  title: string;
  lastSeenAt: string;
  trigger?: "failed" | "gate-waiting" | "write-parked" | "repeating" | "verified-done";
}>): NotificationRecord {
  const trigger = input.trigger ?? "failed";
  return NotificationRecordSchema.parse({
    notificationId: uuidOf(input.seed + 7000),
    actorId: "local-operator",
    dedupeFingerprint: FingerprintSchema.parse(String(input.seed % 10).repeat(64)),
    trigger,
    channel: trigger === "verified-done" ? "inbox" : "ping",
    status: "unread",
    snooze: { state: "not-snoozed" },
    title: input.title,
    summary: `seeded ${trigger} notification`,
    links: [{ kind: "run", runId: uuidOf(input.seed) }],
    count: 1,
    lastSeenAt: input.lastSeenAt,
    version: 1,
    createdAt: input.lastSeenAt,
    updatedAt: input.lastSeenAt,
  });
}
