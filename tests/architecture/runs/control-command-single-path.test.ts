import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { join } from "node:path";
import { describe, it } from "vitest";
import { PHASE1_ACTIVE_COMMAND_ARMS } from "../../../src/backend/runs/commands/command-arms.js";
import { COMMAND_FAMILY_REGISTRY, CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { COMMAND_FIXTURES } from "../../support/fixtures/phase1c-command-fixtures.js";
import { HASH_B, NOW, UUID_2, UUID_4 } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { REPO_ROOT,repoRelative,walkFiles } from "../support/helpers/guard-files.js";
import { withoutCommandAuditReads } from "./helpers/command-audit-read-rules.js";
import { commandAuthorityViolations, movedAuthorityCalls } from "./helpers/control-command-single-path-reach.js";
import { assertCommandExecutorImports, scanCommandExecutorImports } from "./helpers/control-command-single-path-imports.js";
import {
  KERNEL_PATH, RUN_LIFECYCLE_COMMANDS_PATH, readCommandScopeSources, stopCancelsDeclaration,
} from "./helpers/control-command-single-path-scope.js";

function stopHeldCancelMutants(kernel: string): readonly string[] {
  const parsed = ts.createSourceFile("kernel.ts", kernel, ts.ScriptTarget.Latest, true);
  const declaration = stopCancelsDeclaration(parsed);
  assert.ok(declaration);
  const statement = kernel.slice(declaration.getStart(parsed), declaration.end);
  const held = "...workerPauseHeldRuns(repositories, member.workerId, \"paused\").map(held => journaledResetCancel(repositories, held, true))";
  const current = "run === undefined ? [] : [journaledResetCancel(repositories, run, false)]";
  assert.ok(statement.includes(held) && statement.includes(current));
  const without = kernel.slice(0, declaration.getStart(parsed)) + kernel.slice(declaration.end);
  return [
    without.replace('catch (error) { if (workerEffectRefusal(request, error) === undefined) throw error; }\n      return result;', `catch (error) { if (workerEffectRefusal(request, error) === undefined) throw error; }\n      ${statement}\n      return result;`),
    kernel.replace(statement, statement.replace('"paused"', '"requested"')),
    kernel.replace(statement, statement.replace(`, ${held}`, "").replace(held, "")),
    kernel.replace(statement, statement.replace("journaledResetCancel(repositories, held, true)", "executeCancel(dependencies, repositories, held, { now, finishFencedWrite: false })")),
    kernel.replace(statement, statement.replace("run, false", "run, true").replace("held, true", "held, false")),
    kernel.replace(statement, statement.replace("run, false", "run, true")),
    kernel.replace(statement, statement.replace("held, true", "held, false")),
  ];
}

function assertCanonicalScopeMutants(commandSources: ReturnType<typeof readCommandScopeSources>): void {
  const path = "src/backend/storage/sqlite/command-record-row.ts";
  const source = readFileSync(join(REPO_ROOT, path), "utf8");
  const { kernel, worker } = commandSources;
  for (const mutant of [
    kernel.replace("withCanonicalRunCommandScope(repositories, request,", "withCanonicalRunCommandScope(repositories, otherRequest,"),
    kernel.replace("() => dispatchActive(dependencies, repositories, request, { now, auditId }), parentCommandId)", "() => arbitraryDispatch(dependencies, repositories, request, { now, auditId }), parentCommandId)"),
    kernel.replaceAll("dependencies.authority.withAuthorityTransaction", "dependencies.authority.withAuthorityReadSnapshot"),
    kernel.replace('request.family === "ocr-review" || request.family === "start"', 'request.family === "settings" || request.family === "start"'),
    kernel.replace('request.family === "ocr-review" || request.family === "start"', 'request.family === "start"'),
    kernel.replace("repositories.commands.insert(request, parentCommandId);", ""),
    kernel.replace("if (replayed !== undefined) return replayed;", ""),
    kernel.replace("const replayed = admitCommand(dependencies, request, parentCommandId, preferenceCurrent);", "const replayed = undefined;"),
    kernel.replace("const replayed = admitCommand(dependencies, request, parentCommandId, assertEffectCurrent);", "const replayed = undefined;"),
    kernel.replace("if (replayed !== undefined) return replayed;\n          admitted = true;", "admitted = true;"),
    kernel.replace("return applyCommand(dependencies, request, parentCommandId, assertEffectCurrent);", "return applyCommand(dependencies, otherRequest, parentCommandId, assertEffectCurrent);"),
    kernel.replace('executeStart(request, "retry", parentCommandId)', 'executeStart(request, "retry")'),
    kernel.replace("request, { admitted, parentCommandId }", "request, { admitted }"),
    kernel.replace("request, parentCommandId, assertEffectCurrent", "request, undefined, assertEffectCurrent"),
    kernel.replace("await dependencies.preflight.prepare(scope, new AbortController().signal);", "dependencies.preflight.assertReady(scope);"),
    `${kernel}\nconst escapedApplication = applyCommand;`,
  ]) {
    assert.notEqual(mutant, kernel);
    assert.ok(withoutCommandAuditReads(source, path, { kernel: mutant, worker }).includes("commandAudits"));
  }
  for (const mutant of [
    worker.replace("() => executeCancel(dependencies, repositories, cancel, { now, finishFencedWrite: !held }))", "() => executeCancel(dependencies, repositories, request, { now, finishFencedWrite: !held }))"),
    worker.replace("repositories.commands.insert(cancel);", ""),
    ...stopHeldCancelMutants(worker),
    worker.replace("const journaledResetCancel =", "const resetCancel ="),
    worker.replace("const application = withCanonicalRunCommandScope(repositories, cancel,", "repositories.commandAudits.findByCommand(cancel.commandId); const application = withCanonicalRunCommandScope(repositories, cancel,"),
  ]) {
    assert.notEqual(mutant, worker);
    assert.ok(withoutCommandAuditReads(source, path, { kernel, worker: mutant }).includes("commandAudits"));
  }
}
const ASSISTANT_PREFERENCE_PROFILE = "11111111-1111-4111-8111-111111111111";

const CURRENT_COMMAND_FIXTURES: readonly unknown[] = Object.freeze([
  ...COMMAND_FIXTURES,
  { commandId: "67676767-6767-4676-8676-676767676767", requestedAt: NOW, requestedBy: "local-operator", source: "run-detail",
    family: "run", type: "resolve-workbook-row", target: { runId: UUID_2, expectedVersion: 1, libraryId: "workbook-fixture",
      operationId: "operation-fixture", receiptDigest: HASH_B, workbookVersion: 1 }, payload: { sheetId: "sheet-1", rowId: "row-1" } },
  ...["remove-worker", "retry-worker"].map((type, index) => ({
    commandId: index === 0 ? "10101010-1010-4010-8010-101010101010" : "20202020-2020-4020-8020-202020202020",
    requestedAt: NOW, requestedBy: "local-operator", source: "dashboard", family: "worker-browser", type,
    target: { workflowId: "fixture-graph", workerId: "fixture-graph-worker-1", lifetimeId: null, expectedVersion: 0 },
  })),
  {
    commandId: "35353535-3535-4353-8353-353535353535",
    requestedAt: NOW, requestedBy: "local-operator", source: "run-detail", family: "worker-browser", type: "check-parked-write",
    target: {
      workerId: "fixture-graph-worker-9", lifetimeId: "49494949-4949-4494-8494-494949494949", expectedVersion: 1,
      installationId: "33333333-3333-4333-8333-333333333333", profileId: ASSISTANT_PREFERENCE_PROFILE,
      workflowId: "fixture-graph", itemId: "46464646-4646-4464-8464-464646464646",
      runId: "45454545-4545-4454-8454-454545454545", runVersion: 1, runAttempt: 1, traceId: "ab-120000-0001", nodeId: "parked-check",
      writeIntentId: "47474747-4747-4474-8474-474747474747", intentVersion: 1, intentGeneration: 1,
      writeAttemptId: "48484848-4848-4484-8484-484848484848", bindingProofDigest: HASH_B, occurrenceKeyDigest: HASH_B,
    },
  },
  {
    commandId: "12121212-1212-4121-8121-121212121212", requestedAt: NOW,
    requestedBy: "local-operator", source: "dashboard", family: "assistant-model-preference", type: "set-assistant-model-preference",
    target: { profileId: ASSISTANT_PREFERENCE_PROFILE, epoch: 0, expectedRevision: 1 }, payload: { slug: "gpt-6.1-sol", effort: "light" },
  },
  {
    commandId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", requestedAt: NOW,
    requestedBy: "local-operator", source: "dashboard",
    family: "failure-resolution", type: "annotate-failure",
    target: { runId: UUID_2, failureId: UUID_4, expectedVersion: 1 }, payload: { action: "resolve" },
  },
  {
    commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", requestedAt: NOW,
    requestedBy: "local-operator", source: "dashboard",
    family: "workflow-batch", type: "set-batch-grouping",
    target: { batchId: UUID_2, expectedVersion: 1 }, payload: { groupInQueue: false },
  },
  {
    commandId: UUID_2,
    requestedAt: NOW,
    requestedBy: "local-operator",
    source: "dashboard",
    family: "settings",
    type: "apply-protected-settings",
    target: { expectedRevision: 1 },
    payload: {
      protectedSchemaHash: HASH_B,
      writeId: UUID_4,
      entries: { ucpathPassword: { clear: true } },
    },
  },
]);

const EXPECTED_ACTIVE = {
  "ocr-review": ["correct-ocr-record", "discard-ocr-record", "restore-ocr-record", "add-ocr-record"],
  application: ["pause-all", "pause-all-and-quit"],
  "assistant-model-preference": ["set-assistant-model-preference"],
  "failure-resolution": ["annotate-failure"],
  start: ["start-run"],
  "workflow-batch": ["set-batch-grouping"],
  "worker-browser": [
    "check-parked-write",
    "plan-worker-count", "spawn-worker", "stop-worker", "remove-worker", "retry-worker", "pause-worker",
    "resume-worker", "refresh-browser", "reopen-browser",
  ],
  run: [
    "pause", "resume",
    "retry",
    "cancel", "bump", "rename",

    "delete",
    "recheck-write", "resolve-write-absent", "fail-read-back", "resolve-workbook-row", "resolve-workbook-reference-row",

  ],
  gate: ["resolve-gate"],

  notification: ["notification-read", "notification-unread", "notification-snooze", "notification-unsnooze", "notification-read-all", "notification-unread-all", "notification-snooze-all", "notification-unsnooze-all", "notification-clear", "notification-read-listed"],

  intake: [
    "inspect-intake", "confirm-intake-mapping", "correct-intake-row",
    "exclude-intake-row", "validate-intake", "enqueue-intake-manifest",
  ],
  settings: ["apply-settings", "apply-protected-settings"],

} as const;

function carriesVersionBinding(target: Record<string, unknown>, family: string, memberVersions: boolean): boolean {
  return "expectedVersion" in target || "expectedRevision" in target
    || "scope" in target || memberVersions || family === "application" && "runtimeGeneration" in target;
}

describe("control-command-single-path", () => {
  it("pins the exact active arm set", () => {
    assert.deepEqual(PHASE1_ACTIVE_COMMAND_ARMS, EXPECTED_ACTIVE);
    const partitioned = Object.entries(EXPECTED_ACTIVE).flatMap(([family, actions]) => actions.map((action) => `${family}/${action}`));
    const registry = COMMAND_FAMILY_REGISTRY.flatMap(({ family, actions }) =>
      actions.filter(action => action !== "recover-run").map((action) => `${family}/${action}`));
    assert.deepEqual([...partitioned].sort(), [...registry].sort());
    assert.equal(new Set(partitioned).size, partitioned.length);
  });

  it("refuses prohibited audit authority in the same-person restore candidate", () => {
    const path = "src/backend/storage/sqlite/same-person-restore-candidate.ts";
    const source = readFileSync(join(REPO_ROOT, path), "utf8");
    const commandSources = readCommandScopeSources();
    assert.deepEqual(commandAuthorityViolations(path, source, commandSources), []);
    const additions = [
      'function probe(repo: any) { repo.commandAudits.insert({}); }',
      'function probe(repo: any) { return repo.commandAudits.findByCommand("other"); }',
      'const forged = { commandAudits: { findByCommand: () => undefined } };',
      'function probe(repo: any) { return repo["commandAudits"]; }',
      'function probe(repo: any) { return Reflect.get(repo, "commandAudits"); }',
      'function probe(repo: any) { const { commandAudits } = repo; return commandAudits; }',
      'function probe(repo: any) { const audit = repo.commandAudits; return audit; }',
      'export function probe(repo: any) { return repo.commandAudits.get("other"); }',
    ];
    const refusals = additions.map(addition => {
      const candidate = `${source}\n${addition}`;
      assert.notEqual(candidate, source);
      return commandAuthorityViolations(path, candidate, commandSources);
    });
    assert.deepEqual(refusals, additions.map(() => [`${path} reaches commandAudits outside the command kernel`]));
  });

  it("keeps the command journal, audit, and start-plan consumption on exactly one executing path", () => {
    const violations: string[] = [], executorImports: string[] = [];
    let kernelDefinitions = 0;
    const commandSources = readCommandScopeSources();
    for (const file of walkFiles(join(REPO_ROOT, "src"), { extensions: [".ts", ".tsx"] })) {
      const path = repoRelative(file);
      const raw = readFileSync(file, "utf8");
      executorImports.push(...scanCommandExecutorImports(path, raw));
      if (raw.includes("export function createCommandKernel")) kernelDefinitions += 1;
      violations.push(...commandAuthorityViolations(path, raw, commandSources));
    }
    assert.deepEqual(violations, []);
    assert.equal(kernelDefinitions, 1, "exactly one module may define the command kernel");
    assertCommandExecutorImports(executorImports);
    assertCanonicalScopeMutants(commandSources);

    const foreignPath = "src/backend/runs/foreign-command.ts";
    const specifier = '"./commands/../commands/start-command.js"';
    for (const mutant of [
      `import { executeStartRun as start } from ${specifier};`,
      `import * as start from ${specifier};`,
      `const start = () => import(${specifier});`,
      `export { executeStartRun as start } from ${specifier};`,
      `export * from ${specifier};`,
      'import { applyAdministrative } from "./commands/command-application.js";',
      'export { applyAdministrative } from "./commands/command-application.js";',
      'import { pauseApplication } from "./commands/run-command-context.js";',
      'export { pauseApplication } from "./commands/run-command-context.js";',
    ]) {
      assert.throws(() => assertCommandExecutorImports([
        ...executorImports, ...scanCommandExecutorImports(foreignPath, mutant),
      ]), /foreign-command\.ts/u);
    }
    assert.throws(() => assertCommandExecutorImports([
      ...executorImports.filter(entry => !entry.startsWith(`${KERNEL_PATH} -> `)),
      ...scanCommandExecutorImports(KERNEL_PATH, `${commandSources.kernel}\nexport { executeStartRun as start };`),
    ]), /re-export of executeStartRun/u);
    assert.deepEqual(scanCommandExecutorImports(foreignPath, `
      import { type executeStartRun } from ${specifier};
      import { isAdmittedUnsettled } from "./commands/command-replay.js";
      import { executeSettingsCommand } from "./commands/settings-command.js";
    `), []);

    const commandPaths = [KERNEL_PATH, ...movedAuthorityCalls.keys(),
      "src/backend/runs/commands/command-application.ts", "src/backend/runs/commands/command-arms.ts",
      "src/backend/runs/commands/command-assistant.ts", "src/backend/runs/commands/command-serialization.ts",
      "src/backend/runs/commands/command-refusal.ts", "src/backend/runs/commands/gate-command.ts",
      "src/backend/runs/commands/gate-evidence.ts",
      "src/backend/runs/commands/start-workbooks.ts",
      "src/backend/runs/commands/notification-commands.ts",
      "src/backend/runs/commands/run-command-context.ts", RUN_LIFECYCLE_COMMANDS_PATH,
      "src/backend/runs/commands/write-resolution-command.ts"];
    for (const path of commandPaths) {
      const content = readFileSync(join(REPO_ROOT, path), "utf8");
      assert.ok(!/\bDatabaseSync\b/.test(content), `${path} may not hold a raw database handle`);
      assert.ok(!/\bDELETE\s+FROM\b/i.test(content), `${path} may not physically delete authority rows`);
      assert.ok(!/"Delete"/.test(content), "the UI label is Hide, never Delete");
    }
  });

  it("carries a version or immutability binding on every wire arm's target", () => {
    const versionless: string[] = [];
    for (const fixture of CURRENT_COMMAND_FIXTURES) {
      const parsed = CommandRequestSchema.parse(fixture);
      const request = parsed.family === "worker-browser" && "workflowId" in parsed.target
        ? { ...parsed, target: { ...parsed.target, workflowId: "fixture-graph" } } : parsed;
      const target: Record<string, unknown> = request.target;
      const members = target.members;
      const memberVersions = Array.isArray(members) && members.length > 0 && members.every(member => member !== null && typeof member === "object" && "expectedVersion" in member);
      const carries = carriesVersionBinding(target, request.family, memberVersions);
      if (!carries) versionless.push(`${request.family}/${request.type}`);
    }
    assert.deepEqual(versionless, []);
  });

  it("notification stays read/unread/snooze", () => {
    const notification = COMMAND_FAMILY_REGISTRY.find(({ family }) => family === "notification");
    assert.deepEqual(notification?.actions, ["notification-read", "notification-unread", "notification-snooze", "notification-unsnooze", "notification-read-all", "notification-unread-all", "notification-snooze-all", "notification-unsnooze-all", "notification-clear", "notification-read-listed"]);
  });
});
