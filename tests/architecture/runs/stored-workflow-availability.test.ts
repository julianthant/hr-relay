import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import ts from "typescript";
import { it } from "vitest";
import { REPO_ROOT, walkFiles } from "../support/helpers/guard-files.js";

const commandContext = "src/backend/runs/commands/run-command-context.ts";
const commands = [
  commandContext,
  "src/backend/runs/commands/command-kernel.ts",
  "src/backend/runs/commands/gate-command.ts",
  "src/backend/runs/commands/intake-commands.ts",
  "src/backend/runs/commands/run-lifecycle-commands.ts",
  "src/backend/runs/commands/start-command.ts",
  "src/backend/runs/commands/worker-pool-commands.ts",
];
const receiptService = "src/backend/runs/trust/receipt-service.ts";
const workflowRegistry = "src/backend/app/registries/workflow-registry.ts";
const workerCompose = "src/backend/app/composition/worker-compose.ts";
const storedRunReader = "src/backend/runs/queries/stored-run-read.ts";
const activityReader = "src/backend/runs/queries/activity-summaries.ts";
const timelineCompatibility = "src/backend/runs/queries/run-timeline-compatibility.ts";
const queueProjection = "src/backend/runs/projections/run-queue-projection.ts";
const strictOwners = new Map<string, readonly string[]>([
  ["workflowSource", [
    "src/dashboard/app/workflow-sources.ts",
    "src/dashboard/app/loaded-app.tsx",
    "src/dashboard/surfaces/workflows/workflow-catalog-model.ts",
  ]],
  ["requireWorkflowDescriptor", [commandContext]],
  ["resolveDescriptorOrReject", commands],
  ["requireStoredRunWorkflow", [...commands, "src/backend/runs/commands/write-resolution-command.ts"]],
  ["requireDescriptorMatchesEnvelope", commands],
  ["workflowModuleOf", [workflowRegistry]],
  ["childWorkflowModuleOf", [workflowRegistry, workerCompose]],
  ["moduleOf", [workflowRegistry]],
  ["childModuleOf", [workflowRegistry]],
  ["resolveChild", [workflowRegistry, workerCompose, "src/workflows/registry.ts"]],
  ["descriptorFor", [receiptService]],
  ["producerOf", ["src/backend/runs/queries/run-logs.ts"]],
  ["ensureReceipt", [
    receiptService,
    "src/backend/runs/commands/command-kernel.ts",
    "src/backend/runs/commands/run-lifecycle-commands.ts",
    "src/backend/runs/queries/run-detail-types.ts",
    "src/backend/runs/queries/run-detail/receipts-failures.ts",
    "src/backend/app/composition/dashboard/dashboard-wiring.ts",
    "src/backend/app/composition/dashboard/run-detail.ts",
    "src/backend/app/composition/dashboard/trust.ts",
    "src/backend/app/composition/dashboard/write-safety.ts",
    "src/backend/app/composition/explain-compose.ts", // The CLI diagnostic requires an exact registered graph before deriving a receipt.
  ]],
  ["resolveDashboardRunReceipt", ["src/backend/app/composition/dashboard/trust.ts", "src/backend/app/composition/dashboard/write-safety.ts"]],
  ["buildRunWorkbookSection", ["src/backend/runs/workbooks.ts", "src/backend/runs/queries/run-sections.ts"]],
]);

// Dashboard wiring hands the authority gate port to the stored-run boundary; it serves nothing itself.
const gatePortWiring = [
  "src/backend/app/composition/dashboard/notification-wiring.ts",
  "src/backend/app/composition/dashboard/queue.ts",
  "src/backend/app/composition/dashboard/run-detail.ts",
];
const payloadOwners = new Map<string, readonly string[]>([
  ["readTimelineRecords", [storedRunReader, timelineCompatibility, queueProjection]], // Compatibility and Queue fold native timeline identity.
  ["runLogSnapshot", [storedRunReader, queueProjection]],
  ["searchStepNotes", [storedRunReader]],
  ["projectNoteForOperator", []],
  ["listGateResults", [storedRunReader, timelineCompatibility, queueProjection, "src/backend/runs/queries/run-detail-types.ts", "src/backend/runs/queries/run-detail.ts", ...gatePortWiring]],
  ["gateResults", gatePortWiring],
  // Wiring passes the repository through or prunes it; point reads fetch one deterministic event by ID.
  ["timelineEvents", ["src/backend/app/composition/dashboard/dashboard-wiring.ts", "src/backend/app/composition/dashboard/queue.ts", "src/backend/app/composition/dashboard/run-detail.ts",
    "src/backend/app/composition/dashboard/runtime-resources.ts", "src/backend/app/composition/dashboard/timeline.ts",
    "src/backend/runs/queries/ocr-record-members.ts", "src/backend/runs/queries/run-detail/gate-park.ts", "src/backend/runs/queries/run-detail/ucpath-findings.ts"]],
  ["parkedWriteChecks", [storedRunReader]],
  ["readActivityRuns", [activityReader]],
  ["readActivityEvidence", [activityReader]],
]);
const strictWord = new RegExp(`\\b(?:${[...strictOwners.keys(), ...payloadOwners.keys()].join("|")})\\b`, "u");

function strictResolverViolations(file: string, content: string): string[] {
  if (!strictWord.test(content)) return [];
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const violations = new Set<string>();
  const projection = /^src\/backend\/(?:runs\/(?:queries|projections)|app\/composition\/dashboard)\//u.test(file);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      const owners = strictOwners.get(node.text) ?? (projection ? payloadOwners.get(node.text) : undefined);
      if (owners !== undefined && !owners.includes(file)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.add(`${file}:${line + 1} uses ${node.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...violations];
}

it("keeps strict workflow resolution in its catalog, execution and availability boundaries", () => {
  const violations = walkFiles(`${REPO_ROOT}/src`, { extensions: [".ts", ".tsx"] }).flatMap(path =>
    strictResolverViolations(relative(REPO_ROOT, path).replaceAll("\\", "/"), readFileSync(path, "utf8")));
  assert.deepEqual(violations, [], "stored run readers must treat absent workflows as unavailable");
});

it("rejects aliased strict imports and receipt derivation from a new reader", () => {
  const reader = "src/backend/runs/queries/new-reader.ts";
  assert.deepEqual(strictResolverViolations(reader, [
    'import { workflowSource as resolve } from "../../../dashboard/app/workflow-sources.js";',
    'export const read = (run: RunRecord) => [resolve(run.envelope.workflow), trust["ensureReceipt"](run.envelope.runId)];',
  ].join("\n")), [`${reader}:1 uses workflowSource`, `${reader}:2 uses ensureReceipt`]);
});

it("rejects strict registry factory methods from a new reader", () => {
  const reader = "src/backend/runs/queries/new-reader.ts";
  assert.deepEqual(strictResolverViolations(reader, [
    'const modules = createWorkflowRegistry(publicModules, childModules);',
    'const descriptors = createWorkflowDescriptorRegistry(publicDescriptors, childDescriptors);',
    'modules.moduleOf(run.envelope.workflow);',
    'modules["childModuleOf"](parent.envelope.workflow, run.envelope.workflow);',
    'const { resolveChild: resolve } = descriptors;',
    'resolve(parent.envelope.workflow, run.envelope.workflow);',
  ].join("\n")), [`${reader}:3 uses moduleOf`, `${reader}:4 uses childModuleOf`, `${reader}:5 uses resolveChild`]);
});

it("rejects raw timeline, gate and Activity payload access from a new projector", () => {
  const reader = "src/backend/runs/queries/new-reader.ts";
  assert.deepEqual(strictResolverViolations(reader, [
    'import { readTimelineRecords as read } from "../../storage/events/timeline-reader.js";',
    'const log = projection.runLogSnapshot(runId);',
    'const { gateResults: gates } = database.authority;',
    'const matches = source["searchStepNotes"](query, runId);',
    'const activity = database.readActivityEvidence(request);',
  ].join("\n")), [
    `${reader}:1 uses readTimelineRecords`, `${reader}:2 uses runLogSnapshot`, `${reader}:3 uses gateResults`,
    `${reader}:4 uses searchStepNotes`, `${reader}:5 uses readActivityEvidence`,
  ]);
});

it("rejects raw stored payload reads from a dashboard composition reader", () => {
  const reader = "src/backend/app/composition/dashboard/new-reader.ts";
  assert.deepEqual(strictResolverViolations(reader, [
    'const gates = database.authority.gateResults.listByRun(runId);',
    'const records = readTimelineRecords(database.authority.timelineEvents, 0, runId);',
    'const log = projection.runLogSnapshot(runId);',
  ].join("\n")), [`${reader}:1 uses gateResults`, `${reader}:2 uses readTimelineRecords`, `${reader}:2 uses timelineEvents`,
    `${reader}:3 uses runLogSnapshot`]);
});

it("rejects direct timeline pages and parked-write audit reads from a dashboard composition reader", () => {
  const reader = "src/backend/app/composition/dashboard/new-reader.ts";
  assert.deepEqual(strictResolverViolations(reader, [
    'const page = database.authority.timelineEvents.page({ runId, cursor: 0, limit: 50 });',
    'const { timelineEvents: events } = database.authority;',
    'const checks = database.authority.commandAudits.parkedWriteChecks(runId);',
    'const audits = database.authority.commandAudits["parkedWriteChecks"](runId);',
  ].join("\n")), [
    `${reader}:1 uses timelineEvents`, `${reader}:2 uses timelineEvents`, `${reader}:3 uses parkedWriteChecks`, `${reader}:4 uses parkedWriteChecks`,
  ]);
  const query = "src/backend/runs/queries/run-detail/new-reader.ts";
  assert.deepEqual(strictResolverViolations(query, 'const checks = repositories.commandAudits.parkedWriteChecks(runId);'),
    [`${query}:1 uses parkedWriteChecks`]);
});
