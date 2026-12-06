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
const workerExecutionRegistry = "src/backend/app/composition/worker/execution-registry.ts";
const storedRunReader = "src/backend/runs/queries/stored-run-read.ts";
const activityReader = "src/backend/runs/queries/activity-summaries.ts";
const timelineCompatibility = "src/backend/runs/queries/run-timeline-compatibility.ts";
const queueProjection = "src/backend/runs/projections/run-queue-projection.ts";
const queueLogs = "src/backend/runs/projections/run-queue-projection/projection-logs.ts";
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
  ["childWorkflowModuleOf", [workflowRegistry]],
  ["moduleOf", [workflowRegistry]],
  ["childModuleOf", [workflowRegistry]],
  ["resolveChild", [workflowRegistry, workerExecutionRegistry, "src/workflows/registry.ts"]],
  ["descriptorFor", [receiptService]],
  ["producerOf", ["src/backend/runs/queries/run-logs.ts"]],
  ["ensureReceipt", [
    receiptService,
    "src/backend/runs/commands/command-kernel.ts",
    "src/backend/runs/commands/run-lifecycle-commands.ts",
    "src/backend/runs/queries/run-detail-types.ts",
    "src/backend/runs/queries/run-detail/receipts-failures.ts",
    "src/backend/app/composition/dashboard/dashboard-wiring.ts",
    "src/backend/app/composition/dashboard/preview-reads.ts",
    "src/backend/app/composition/dashboard/run-detail.ts",
    "src/backend/app/composition/dashboard/trust.ts",
    "src/backend/app/composition/dashboard/write-safety.ts",
    "src/backend/app/composition/explain-compose.ts", // The CLI diagnostic requires an exact registered graph before deriving a receipt.
  ]],
  ["resolveDashboardRunReceipt", ["src/backend/app/composition/dashboard/trust.ts", "src/backend/app/composition/dashboard/write-safety.ts"]],
  ["buildRunWorkbookSection", ["src/backend/runs/workbooks.ts", "src/backend/runs/queries/run-sections.ts"]],
]);

// Dashboard wiring hands the authority gate port to the stored-run boundary; it serves nothing itself.
const runDetailComposition = "src/backend/app/composition/dashboard/run-detail.ts";
const runDetailLaneReader = "src/backend/runs/queries/run-detail/read-lane.ts";
const activityComposition = "src/backend/app/composition/dashboard/activity.ts";
const writeSafetyComposition = "src/backend/app/composition/dashboard/write-safety.ts";
const gatePortWiring = [
  "src/backend/app/composition/dashboard/notification-wiring.ts",
  "src/backend/app/composition/dashboard/queue.ts",
  "src/backend/app/composition/dashboard/run-detail.ts",
];
const payloadOwners = new Map<string, readonly string[]>([
  ["readTimelineRecords", [storedRunReader, timelineCompatibility, queueLogs]], // Compatibility and the Queue Logs fold native timeline identity.
  ["runLogSnapshot", [storedRunReader, queueProjection]],
  ["searchStepNotes", [storedRunReader]],
  ["projectNoteForOperator", []],
  ["listGateResults", [storedRunReader, timelineCompatibility, "src/backend/runs/queries/run-detail.ts", ...gatePortWiring]],
  ["gateResults", gatePortWiring],
  // Wiring passes the repository through or prunes it; point reads fetch one deterministic event by ID.
  ["timelineEvents", ["src/backend/app/composition/dashboard/dashboard-wiring.ts", "src/backend/app/composition/dashboard/queue.ts", "src/backend/app/composition/dashboard/run-detail.ts",
    "src/backend/app/composition/dashboard/preview-reads.ts", "src/backend/app/composition/dashboard/runtime-resources.ts", "src/backend/app/composition/dashboard/timeline.ts",
    "src/backend/runs/queries/ocr-record-members.ts", "src/backend/runs/queries/run-detail/gate-park.ts", "src/backend/runs/queries/run-detail/ucpath-findings.ts"]],
  ["parkedWriteChecks", [storedRunReader]],
  ["readActivityRuns", [activityReader]],
  ["readActivityEvidence", [activityReader]],
  // The run-read lane pages notes through its admitted log reader; composition hands that reader on.
  ["timeline()", [runDetailLaneReader, runDetailComposition, activityComposition, writeSafetyComposition]],
]);
const composition = /^src\/backend\/app\/composition\/dashboard\//u;
// A composition owner hands a port to a reader as an object member or call argument; these few read a port's own facts.
const compositionReaders = new Map<string, readonly string[]>([
  ["timelineEvents", ["src/backend/app/composition/dashboard/timeline.ts", // Retention prunes the log; it serves nothing.
    // Wiring overlays the evidence repository with the log files' pages: the Queue fold and main-thread run detail.
    "src/backend/app/composition/dashboard/dashboard-wiring.ts"]],
]);
const strictWord = new RegExp(`\\b(?:${[...strictOwners.keys(), ...payloadOwners.keys()].map(name => name.replace("()", "")).join("|")})\\b`, "u");

function typePosition(node: ts.Node): boolean {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (ts.isTypeNode(current) || ts.isTypeElement(current) || ts.isInterfaceDeclaration(current) || ts.isTypeAliasDeclaration(current)) return true;
  }
  return false;
}

/** The expression a port name denotes: its property or bracket access, and for `timeline()` the call. */
function portExpression(node: ts.Identifier | ts.StringLiteralLike): ts.Node {
  const access = node.parent;
  const named = (ts.isPropertyAccessExpression(access) && access.name === node) || (ts.isElementAccessExpression(access) && access.argumentExpression === node);
  if (!named) return node;
  return ts.isCallExpression(access.parent) && access.parent.expression === access && portName(node) === "timeline()" ? access.parent : access;
}

function handedOn(node: ts.Node): boolean {
  const parent = node.parent;
  return ts.isPropertyAssignment(parent) && parent.initializer === node || ts.isCallExpression(parent) && parent.arguments.some(argument => argument === node);
}

/** Wiring names a port, hands it (or a `??` fallback to it) on as a member or argument, or hands on an arrow whose whole body is one method call on it. */
function wiringPosition(node: ts.Identifier | ts.StringLiteralLike): boolean {
  const parent = node.parent;
  if ((ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) && parent.name === node) return true;
  let port = portExpression(node);
  if (ts.isBinaryExpression(port.parent) && port.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && port.parent.right === port) port = port.parent;
  if (handedOn(port)) return true;
  const method = port.parent;
  if (!ts.isPropertyAccessExpression(method) || method.expression !== port) return false;
  const call = method.parent;
  return ts.isCallExpression(call) && call.expression === method && ts.isArrowFunction(call.parent) && call.parent.body === call && handedOn(call.parent);
}

/** `timeline()` is the call, or the method taken into a variable or destructured before it is called. */
function portName(node: ts.Identifier | ts.StringLiteralLike): string {
  if (node.text !== "timeline") return node.text;
  const access = node.parent;
  const named = ts.isPropertyAccessExpression(access) && access.name === node || ts.isElementAccessExpression(access) && access.argumentExpression === node;
  const holder = access.parent;
  const called = named && ts.isCallExpression(holder) && holder.expression === access;
  const aliased = named && (ts.isVariableDeclaration(holder) && holder.initializer === access
    || ts.isBinaryExpression(holder) && holder.operatorToken.kind === ts.SyntaxKind.EqualsToken && holder.right === access);
  const destructured = ts.isBindingElement(access) && (access.propertyName ?? access.name) === node && ts.isVariableDeclaration(access.parent.parent);
  return called || aliased || destructured ? "timeline()" : node.text;
}

function initializes(node: ts.Node, name: string): boolean {
  const declaration = node.parent;
  return ts.isVariableDeclaration(declaration) && declaration.initializer === node
    && ts.isIdentifier(declaration.name) && declaration.name.text === name;
}

function runDetailTimelineWiring(call: ts.CallExpression): boolean {
  const owner = call.parent;
  return ts.isCallExpression(owner) && owner.expression.getText() === "laneTimeline" && owner.arguments.length === 2
    && owner.arguments[0]?.getText() === "authority.timelineEvents" && owner.arguments[1] === call && initializes(owner, "timeline");
}

function activityTimelineWiring(call: ts.CallExpression): boolean {
  const owner = call.parent;
  return ts.isConditionalExpression(owner) && owner.whenTrue === call
    && owner.condition.getText() === "readLogTiming" && owner.whenFalse.getText() === "undefined" && initializes(owner, "timing");
}

function writeSafetyTimelineInput(node: ts.Identifier | ts.StringLiteralLike): boolean {
  const binding = node.parent;
  if (!ts.isBindingElement(binding) || binding.name !== node || binding.propertyName !== undefined
    || binding.initializer !== undefined || binding.dotDotDotToken !== undefined) return false;
  const pattern = binding.parent;
  const declaration = pattern.parent;
  return ts.isObjectBindingPattern(pattern) && ts.isVariableDeclaration(declaration)
    && declaration.initializer?.getText() === "input";
}

function approvedTimelineWiring(file: string, node: ts.Identifier | ts.StringLiteralLike): boolean {
  if (file === writeSafetyComposition) return writeSafetyTimelineInput(node);
  const call = portExpression(node);
  if (!ts.isCallExpression(call) || call.arguments.length !== 0 || call.questionDotToken !== undefined) return false;
  const access = call.expression;
  if ((!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) || access.questionDotToken !== undefined) return false;
  const receiver = access.expression.getText();
  if (file === runDetailLaneReader) return receiver === "context.logs" && initializes(call, "timeline");
  if (receiver !== "logs") return false;
  if (file === runDetailComposition) return runDetailTimelineWiring(call);
  return file === activityComposition && activityTimelineWiring(call);
}

function strictResolverViolations(file: string, content: string): string[] {
  if (!strictWord.test(content)) return [];
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const violations = new Set<string>();
  const projection = /^src\/backend\/(?:runs\/(?:queries|projections)|app\/composition\/dashboard)\//u.test(file);
  const visit = (node: ts.Node): void => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && !typePosition(node)) {
      const name = portName(node);
      const strict = strictOwners.get(name);
      const owners = strict ?? (projection ? payloadOwners.get(name) : undefined);
      const allowed = owners?.includes(file) === true && (name === "timeline()" ? approvedTimelineWiring(file, node)
        : strict !== undefined || !composition.test(file) || wiringPosition(node) || compositionReaders.get(name)?.includes(file) === true);
      if (owners !== undefined && !allowed) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.add(`${file}:${line + 1} uses ${name}`);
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

it("rejects raw lane timeline pages and a Queue gate-result read outside the stored-run boundary", () => {
  const reader = "src/backend/runs/queries/new-reader.ts";
  assert.deepEqual(strictResolverViolations(reader, [
    "const log = context.logs.timeline();",
    "const page = context.logs.timeline().page({ runId, cursor: 0, limit: 50 });",
    "type Port = { timeline(): TimelineLogReader };",
  ].join("\n")), [`${reader}:1 uses timeline()`, `${reader}:2 uses timeline()`]);
  assert.deepEqual(strictResolverViolations(runDetailLaneReader, [
    "const timeline = context.logs.timeline();",
    "serve(context.logs.timeline());",
    "const deps = { log: context.logs.timeline() };",
  ].join("\n")), [`${runDetailLaneReader}:2 uses timeline()`, `${runDetailLaneReader}:3 uses timeline()`]);
  const queue = "src/backend/runs/projections/run-queue-projection.ts";
  assert.deepEqual(strictResolverViolations(queue, [
    "interface Deps { listGateResults(runId: string): readonly GateResultRecord[] }",
    "const gates = this.#deps.authority.listGateResults(runId);",
  ].join("\n")), [`${queue}:2 uses listGateResults`]);
});

it("limits a dashboard composition owner to handing ports to readers", () => {
  const wiring = "src/backend/app/composition/dashboard/queue.ts";
  assert.deepEqual(strictResolverViolations(wiring, [
    "const deps = { listGateResults: runId => database.authority.gateResults.listByRun(runId), timeline: database.authority.timelineEvents };",
    "const gates = database.authority.gateResults.listByRun(runId);",
    "const { timelineEvents } = database.authority;",
  ].join("\n")), [`${wiring}:2 uses gateResults`, `${wiring}:3 uses timelineEvents`]);
  const lane = "src/backend/app/composition/dashboard/run-detail.ts";
  assert.deepEqual(strictResolverViolations(lane, [
    "const timeline = laneTimeline(authority.timelineEvents, logs.timeline());",
    "const log = logs.timeline();",
    "const notes = logs.timeline().page({ runId, cursor: 0, limit: 50 });",
    "serve(logs.timeline());",
    "const deps = { log: logs.timeline() };",
    "const other = laneTimeline(authority.timelineEvents, logs.timeline());",
    "const timeline = laneTimeline(authority.timelineEvents, logs.timeline(), other);",
  ].join("\n")), [`${lane}:2 uses timeline()`, `${lane}:3 uses timeline()`, `${lane}:4 uses timeline()`, `${lane}:5 uses timeline()`,
    `${lane}:6 uses timeline()`, `${lane}:7 uses timeline()`]);
});

it("admits write safety's supplied timeline reader and rejects lane log reads there", () => {
  assert.deepEqual(strictResolverViolations(writeSafetyComposition, [
    "const { timeline } = input;",
    "const { timeline } = logs;",
    "const { timeline = logs.timeline() } = input;",
    "const read = input.timeline;",
    "const raw = logs.timeline().page({ runId, cursor: 0, limit: 50 });",
  ].join("\n")), [`${writeSafetyComposition}:2 uses timeline()`, `${writeSafetyComposition}:3 uses timeline()`,
    `${writeSafetyComposition}:4 uses timeline()`, `${writeSafetyComposition}:5 uses timeline()`]);
});

it("rejects reads wrapped in an object or argument and bracket access to the lane timeline from a composition owner", () => {
  const wiring = "src/backend/app/composition/dashboard/queue.ts";
  assert.deepEqual(strictResolverViolations(wiring, [
    "const deps = { gates: database.authority.gateResults.listByRun(runId) };",
    "serve({ events: database.authority.timelineEvents.page({ runId, cursor: 0, limit: 50 }) });",
    "const deps = { listGateResults: runId => database.authority.gateResults.listByRun(runId).map(redact) };",
  ].join("\n")), [`${wiring}:1 uses gateResults`, `${wiring}:2 uses timelineEvents`, `${wiring}:3 uses gateResults`]);
  const lane = "src/backend/app/composition/dashboard/run-detail.ts";
  assert.deepEqual(strictResolverViolations(lane, [
    "const deps = { page: logs.timeline().page({ runId, cursor: 0, limit: 50 }) };",
    "serve(logs.timeline().page({ runId, cursor: 0, limit: 50 }));",
    "const log = logs[\"timeline\"]();",
    "const timeline = laneTimeline(authority.timelineEvents, logs[\"timeline\"]());",
  ].join("\n")), [`${lane}:1 uses timeline()`, `${lane}:2 uses timeline()`, `${lane}:3 uses timeline()`]);
});

it("admits only Activity's timing expression and rejects aliased lane timeline reads", () => {
  assert.deepEqual(strictResolverViolations(activityComposition, [
    "const timing = readLogTiming ? logs.timeline() : undefined;",
    "const page = logs.timeline().page({ runId, cursor: 0, limit: 50 });",
    "const log = readLogTiming ? logs.timeline().page({ runId, cursor: 0, limit: 50 }) : undefined;",
    "const read = logs.timeline; const notes = read().page({ runId, cursor: 0, limit: 50 });",
    "const { timeline } = logs;",
    "serve(logs.timeline());",
    "const deps = { log: fallback ?? logs.timeline() };",
    "const timing = shouldExpose ? logs.timeline() : undefined;",
    "const timing = readLogTiming ? logs.timeline() : fallback;",
  ].join("\n")), [`${activityComposition}:2 uses timeline()`, `${activityComposition}:3 uses timeline()`,
    `${activityComposition}:4 uses timeline()`, `${activityComposition}:5 uses timeline()`, `${activityComposition}:6 uses timeline()`,
    `${activityComposition}:7 uses timeline()`, `${activityComposition}:8 uses timeline()`, `${activityComposition}:9 uses timeline()`]);
  const reader = "src/backend/runs/queries/new-reader.ts";
  assert.deepEqual(strictResolverViolations(reader, [
    "const read = logs.timeline;",
    "let other; other = logs[\"timeline\"];",
    "const { timeline: page } = context.logs;",
    "const steps = descriptor.timeline.map(group => group.key);",
  ].join("\n")), [`${reader}:1 uses timeline()`, `${reader}:2 uses timeline()`, `${reader}:3 uses timeline()`]);
});
