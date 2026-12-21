import { readingRetryCapability, standaloneRetrySourceMatches } from "../../../../src/dashboard/app/commands/retry-source.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { composeCommandRequest } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { PHASE1_ACTIVE_COMMAND_ARMS } from "../../../../src/backend/runs/commands/command-arms.js";
import { queueRowActions, type QueueRowActionFacts } from "../../../../src/backend/runs/projections/queue-row-actions.js";
import { ActionCommandKeySchema, ActionDescriptorWireSchema, type ActionDescriptorWire } from "../../../../src/models/dashboard/actions.js";
import { QueueStatusSchema, QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { selectiveOcrRetryFixture } from "../../../support/fixtures/dashboard/standalone-ocr-roster.js";

type Status = z.infer<typeof QueueStatusSchema>;
const uuid = (n: number): string => {
  const digits = String(n).padStart(12, "0");
  return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-4000-8000-${digits}`;
};

function factsFor(status: Status, over: Partial<QueueRowActionFacts> = {}): QueueRowActionFacts {
  return {
    status,
    rowRevision: 7,
    dryRun: false,
    isChild: false,
    parkedWrite: false,
    memberCount: 0,
    isMember: false,
    named: false,
    hasReviewPanel: false,
    ...over,
  };
}

describe("queue-row action descriptors — every served verb has a command behind it", () => {
  const served = QueueStatusSchema.options.flatMap((status) => [
    ...queueRowActions(STANDARD_WORKFLOW_ACTIONS, factsFor(status)),
    ...queueRowActions(STANDARD_WORKFLOW_ACTIONS, { ...factsFor(status), ...(status === "failed" ? { recoverySource: "failed" as const } : {}) }),
    ...queueRowActions(STANDARD_WORKFLOW_ACTIONS, factsFor(status, { isChild: true, memberCount: 0 })),
    ...queueRowActions(STANDARD_WORKFLOW_ACTIONS, factsFor(status, { memberCount: 3 })),
  ]);

  it("composes every served descriptor into a request the kernel's own union parses", () => {
    for (const action of served) {
      if (action.kind === "navigation") {
        assert.equal(ActionDescriptorWireSchema.parse(action).kind, "navigation");
        assert.equal("command" in action, false);
        continue;
      }
      assert.ok(action.kind === "command");
      const composed = composeCommandRequest(
        action,
        { runId: uuid(1), expectedVersion: action.expectedVersion },
        {
          actorId: "local-operator",
          source: "queue",

          renameAnswer: "Friday exception pack",
        },
      );
      assert.equal(
        composed.state,
        "ready",
        `${action.key} refused composition: ${composed.state === "refused" ? composed.reason : ""}`,
      );
      const parsed = CommandRequestSchema.safeParse(composed.request);
      assert.ok(parsed.success, `${action.key} composed an envelope the kernel refuses`);
    }
  });

  it("refuses a rename with no answer or an illegal name, and sends an empty name as a clear", () => {
    const rename = served.find((action) => action.kind === "command" && action.command === "rename");
    assert.ok(rename?.kind === "command", "the projection served no rename to test");
    const target = { runId: uuid(1), expectedVersion: rename.expectedVersion };
    const base = { actorId: "local-operator", source: "queue" } as const;

    const unanswered = composeCommandRequest(rename, target, base);
    assert.equal(unanswered.state, "refused");
    if (unanswered.state === "refused") assert.match(unanswered.reason, /no name was supplied/);

    for (const blank of ["", "   "]) {
      const composed = composeCommandRequest(rename, target, { ...base, renameAnswer: blank });
      assert.equal(composed.state, "ready", `"${blank}" should clear the name`);
      if (composed.state !== "ready") continue;
      const parsed = CommandRequestSchema.safeParse(composed.request);
      assert.ok(parsed.success);
      if (!parsed.success || parsed.data.type !== "rename") continue;
      assert.deepEqual(parsed.data.payload, { displayName: "" });
    }

    const tooLong = composeCommandRequest(rename, target, { ...base, renameAnswer: "x".repeat(121) });
    assert.equal(tooLong.state, "refused");

    const ok = composeCommandRequest(rename, target, { ...base, renameAnswer: "  Friday exception pack  " });
    assert.equal(ok.state, "ready");
    if (ok.state !== "ready") return;
    const parsed = CommandRequestSchema.safeParse(ok.request);
    assert.ok(parsed.success);
    if (!parsed.success) return;
    assert.equal(parsed.data.family, "run");
    assert.equal(parsed.data.type, "rename");
    assert.deepEqual(
      parsed.data.type === "rename" ? parsed.data.payload : undefined,
      { displayName: "Friday exception pack" },
    );

    assert.equal(parsed.data.target.expectedVersion, rename.expectedVersion);
  });

  it("catches a synthesized descriptor whose verb this path cannot send", () => {
    const unreachable = ["edit-checkpoint", "recheck-write", "resolve-write-absent"] as const;
    for (const command of unreachable) {
      assert.ok(
        !served.some((action) => action.kind === "command" && action.command === command),
        `the projection serves "${command}", which this test asserts it must not`,
      );
    }

    assert.ok(!(PHASE1_ACTIVE_COMMAND_ARMS.run as readonly string[]).includes("edit-checkpoint"));

    assert.ok(!(ActionCommandKeySchema.options as readonly string[]).includes("force-done"));
    assert.ok(!(PHASE1_ACTIVE_COMMAND_ARMS.run as readonly string[]).includes("force-done"));

    const refused = composeCommandRequest(
      ActionDescriptorWireSchema.parse({
        kind: "command", command: "resolve-write-absent", key: "x", label: "x",
        intent: "neutral", placement: ["footer"], expectedVersion: 1,
        writeTarget: { writeIntentId: uuid(4), intentGeneration: 1, writeAttemptId: uuid(5),
          bindingProofDigest: "a".repeat(64), occurrenceKeyDigest: "b".repeat(64) },
      }) as Extract<ActionDescriptorWire, { kind: "command" }>,
      { runId: uuid(1), expectedVersion: 1 },
      { actorId: "local-operator", source: "queue" },
    );
    assert.equal(refused.state, "refused");
  });
});

it("requires the exact projected cancelled Standalone OCR Retry action and target", () => {
  const { row, source } = selectiveOcrRetryFixture("current", "cancelled");
  const action = row.actions.find(candidate => candidate.key === "retry");
  assert.ok(action?.kind === "command");
  const context = { actorId: "local-operator", source: "queue" } as const;
  assert.equal(composeCommandRequest(action, source, context).state, "refused");
  assert.equal(composeCommandRequest(action, source, { ...context, cancelledStandaloneRetry: { ...row, actions: [] } }).state, "refused");
  const served = { ...context, cancelledStandaloneRetry: row };
  assert.equal(composeCommandRequest(action, { ...source, expectedVersion: source.expectedVersion + 1 }, served).state, "refused");
  assert.equal(composeCommandRequest({ ...action, label: "Other Retry" }, source, served).state, "refused");
  for (const origin of ["queue", "run-detail"] as const) {
    const command = composeCommandRequest(action, source, { ...served, source: origin });
    assert.ok(command.state === "ready");
    const request = CommandRequestSchema.parse(command.request);
    assert.deepEqual(request.target, source);
    assert.equal(request.source, origin);
  }
});


it.each(["current", "missing", "foreign", "unavailable", "different version", "other PDF root"] as const)("requires exact failed reading capability for Retry and source proof (%s)", async evidence => {
  const fixture = selectiveOcrRetryFixture("current");
  const catalog = buildWorkflowCatalog(launchWorkflows(fixture.profile.bootstrap.workflows));
  const reading = catalog.find(entry => entry.id === fixture.row.workflowId);
  const other = catalog.find(entry => entry.id === "emergency-contact");
  assert.ok(reading?.served && other?.served?.uploadRun?.pdfInput);
  const workflow = {
    current: reading,
    missing: undefined,
    foreign: other,
    unavailable: { ...reading, launch: { state: "unavailable" as const, label: "Unavailable", reason: "Synthetic refusal" } },
    "different version": { ...reading, served: { ...reading.served, version: reading.served.version + 1 } },
    "other PDF root": other,
  }[evidence];
  const original = await fixture.retryReads.runDetail(fixture.row.runId);
  const section = await fixture.retryReads.runSection(fixture.row.runId, "failure");
  assert.ok(section.section === "failure" && section.payload.state === "available");
  const row = evidence === "other PDF root" ? QueueSurfaceWireSchema.parse({ ...fixture.row, workflowId: other.served.workflowId, descriptorVersion: other.served.version }) : fixture.row;
  const detail = { ...original, header: { ...original.header, workflowId: row.workflowId } };
  const failure = { ...section.payload.value, workflowId: row.workflowId };
  assert.ok(failure.retry);
  assert.equal(readingRetryCapability(row, workflow), evidence === "current" ? true : evidence === "other PDF root" ? false : undefined);
  assert.equal(standaloneRetrySourceMatches(row, detail, fixture.source, workflow), evidence === "current");
  assert.equal(composeCommandRequest(failure.retry, fixture.source, { actorId: "local-operator", source: "run-detail",
    standaloneRetry: { row, detail, failure, workflow } }).state, evidence === "current" ? "ready" : "refused");
});
