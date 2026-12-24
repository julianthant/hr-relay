import { ItemAttemptHistoryResponseSchema } from "../../../../src/models/dashboard/item-attempt-history.js";
import { FIXTURE_DAY_WIRE } from "../../fixtures/dashboard/fixture-queue.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "../../fixtures/dashboard/fixture-chatgpt-account.js";
import { uuidOf } from "../../fixtures/dashboard/fixture-identity.js";
import { DashboardDayWireSchema, QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import assert from "node:assert/strict";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { START_DOOR_ABSENCE } from "../../../../src/dashboard/surfaces/run-start/run-start-model.js";
import { type RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { StartPlanWireSchema as StartPlanResponseSchema, type StartPlanWire as StartPlanResponse } from "../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import type { PreflightReadinessWire } from "../../../../src/models/preflight/preflight-contract.js";
import { FIXTURE_BOOTSTRAP } from "./mock-world/fixture-day.js";

const ACTOR_ID = "local-operator";
const WORKFLOW_ID = "person-lookup";

const TYPED = "10873698";
const HASH = "a".repeat(64);

function workflows() {
  return parseWorkflows(FIXTURE_BOOTSTRAP.workflows).map(
    (entry): RunStartWorkflow => {
      const start = entry.start;
      return {
        workflowId: String(entry.id),
        label: entry.label,
        categoryId: entry.categoryId,
        role: entry.role,
        icon: entry.icon,
        ...(entry.code === undefined ? {} : { code: entry.code }),
        ...(start.summary === undefined ? {} : { summary: start.summary }),
        enqueue: start.enqueue,
        version: start.version,
        steps: start.steps,
        ...(start.rows === undefined ? {} : { rows: start.rows }),
        inputRun:
          start.inputRun === undefined
            ? { state: "absent", reason: START_DOOR_ABSENCE["no-typed-input"] }
            : { state: "present", surface: start.inputRun },
        spreadsheetIntake: start.spreadsheetIntake, requiredWorkbookFields: start.requiredWorkbookFields,
        workbookReference: start.workbookReference,
      };
    },
  );

}

function planResponse(startPlanId: string): StartPlanResponse {
  return StartPlanResponseSchema.parse({
    wireVersion: 1,
    startPlanId,
    workflowId: WORKFLOW_ID,
    expectedVersion: 4,
    expiresAt: "2026-08-26T21:47:03.000Z",
    dryRun: false,
    priority: "interactive",
    plannedBy: ACTOR_ID,
    configSnapshotId: "c0000000-0000-4000-8000-000000000001",
    fingerprints: {
      descriptorFingerprint: HASH,
      configFingerprint: HASH,
      ingressSchemaHash: HASH,
      canonicalInputSchemaHash: HASH,
      inputFingerprint: HASH,
    },
    planned: [{
      logicalKey: "entry:1",
      title: "Ada Lovelace",
      subtitle: "E1234567",
      matchKey: "eid:E1234567",
    }],
    refused: [],
  });
}

function commandResults() {
  const APPLIED: CommandResult = CommandResultSchema.parse({
    state: "applied",
    commandId: "3a000000-0000-4000-8000-000000000001",
    affectedTargets: [{
      family: "start",
      workflowId: WORKFLOW_ID,
      startPlanId: "5a000000-0000-4000-8000-000000000001",
      expectedVersion: 4,
    }],
  });

  const CONFLICT: CommandResult = CommandResultSchema.parse({
    state: "conflict",
    commandId: "3a000000-0000-4000-8000-000000000002",
    currentVersion: 7,
    message: "The start plan was built against version 4.",
  });

  return { APPLIED, CONFLICT };
}

type ServedCheck = Readonly<{ check: string; status: "pass" | "warning" | "fail"; summary?: string }>;
function readiness(checks: readonly ServedCheck[]): PreflightReadinessWire {
  const results = checks.map(({ check, status, summary }) => status === "pass" ? { status, check, summary: summary ?? `${check} is ready` }
    : status === "warning" ? { status, check, summary: summary ?? `${check} needs attention`, impact: "A feature may be unavailable.", remediation: "Review it." }
    : { status, check, summary: summary ?? `${check} is not ready`, blocks: ["dashboard.serve"], remediation: "Fix it." });
  return { state: "present", report: { configFingerprint: HASH, descriptorFingerprint: HASH, checkedAt: "2026-08-26T21:00:00.000Z",
    requestedCapabilities: ["dashboard.serve"], results } } as unknown as PreflightReadinessWire;
}

function strictClient(methods: Partial<DashboardClient>): DashboardClient {
  const handler: ProxyHandler<Partial<DashboardClient>> = {
    get(target, property): unknown {
      const impl: unknown = Reflect.get(target, property);
      if (impl === undefined) {
        throw new Error(
          `the Run Modal reached for client.${String(property)}, which this case does not serve`,
        );
      }
      return impl;
    },
  };
  return new Proxy(methods, handler) as DashboardClient;
}

function clientFor(served: Partial<DashboardClient>, READY: PreflightReadinessWire): DashboardClient {
  const submitStartPlan = served.submitStartPlan;
  const executeCommand = served.executeCommand;
  let reviewedPlan: StartPlanResponse | undefined;
  let readback: ReturnType<typeof DashboardDayWireSchema.parse> | undefined;
  const methods: Partial<DashboardClient> = { ...served,
    readPreflight: served.readPreflight ?? (async () => READY),
    checkChatGptAccount: served.checkChatGptAccount ?? (async () => FIXTURE_CHATGPT_OCR_AVAILABLE),
    ...(submitStartPlan === undefined ? {} : { submitStartPlan: async (input: unknown) => {
      reviewedPlan = await submitStartPlan(input);
      return reviewedPlan;
    } }),
    ...(executeCommand === undefined ? {} : { executeCommand: async (input: unknown) => {
      const command = StartCommandRequestSchema.parse(input);
      const reply = await executeCommand(input);
      if (reply.state !== "applied" && reply.state !== "already-applied") return { ...reply, commandId: command.commandId };
      assert.ok(reviewedPlan, "applied fixture requires its reviewed plan");
      const plan = reviewedPlan;
      const base = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.parent === null);
      assert.ok(base, "fixture has a canonical root row");
      const rows = plan.planned.map((_, index) => QueueSurfaceWireSchema.parse({ ...base,
        runId: uuidOf(600 + index), workflowId: command.target.workflowId, actorId: command.requestedBy,
        descriptorHash: plan.fingerprints.descriptorFingerprint, configFingerprint: plan.fingerprints.configFingerprint,
        dryRun: plan.dryRun, session: { state: "present", itemScope: command.target.workflowId === "person-lookup" ? "session" : "workflow", sessionId: uuidOf(900),
          origin: { kind: "start-plan", startPlanId: plan.startPlanId, actorId: command.requestedBy } }, actions: [],
      }));
      readback = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: rows });
      return CommandResultSchema.parse({ ...reply, commandId: command.commandId, affectedTargets: [
        { family: "start", ...command.target }, ...rows.map(row => ({ family: "run", runId: row.runId })),
      ] });
    } }),
    startCommandResult: served.startCommandResult ?? (async () => ({ state: "unavailable" })),
    itemAttemptHistory: served.itemAttemptHistory ?? (async runId => {
      assert.ok(readback, "fixture history requires an admitted command");
      const row = readback.queueSurfaces.find(row => row.runId === runId);
      assert.ok(row, "fixture history selects the admitted run");
      const identity = { runId, workflowId: row.workflowId, itemId: row.itemId, attempt: row.attempt, rowRevision: row.rowRevision };
      return ItemAttemptHistoryResponseSchema.parse({ schemaVersion: 1, state: "available",
        selected: { ...identity, state: "present", disposition: "live" }, item: { workflowId: row.workflowId, itemId: row.itemId },
        page: { limit: 50, offset: 0, totalEntries: 1, nextCursor: null,
          entries: [{ ...identity, disposition: "live", partitionDay: readback.day }] },
      });
    }),
    dashboardDay: served.dashboardDay ?? (async () => {
      assert.ok(readback, "fixture readback requires an admitted command");
      return readback;
    }),
  };
  return strictClient(methods);
}

export function dialogFixtures() {
  const READY = readiness([{ check: "config.valid", status: "pass" }, { check: "secrets.ucpath-sso", status: "pass" }]);
  return { ACTOR_ID, WORKFLOW_ID, TYPED, HASH, WORKFLOWS: workflows(), planResponse, readiness, READY,
    ...commandResults(), stubClient: (served: Partial<DashboardClient>) => clientFor(served, READY) };
}
