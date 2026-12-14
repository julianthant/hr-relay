import { createGuardProgram } from "../../support/helpers/caching-compiler-host.js";

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { expressionPath, findNodes, callSites, methodNamed, isDescendant, hasCheckedSingleSettlement, hasOrderedBulkSettlement, hasRequiredReadbackSettlement, isRunBindingDelegation } from "./command-settlement.js";

const SCAN_ROOT = "src/dashboard";
const OUTCOME_FIXTURES = "tests/architecture/runs/fixtures/command-result";
const FIXTURE = "tests/architecture/runs/fixtures/command-result-unhandled-conflict.ts";
const FIXTURE_UNFOLDED = "tests/architecture/runs/fixtures/command-result-unfolded-dispatch.ts";
const FIXTURE_PARTIAL_FOLD = "tests/architecture/runs/fixtures/command-result-partial-fold.ts";

const EXEMPT = new Set([
  "src/dashboard/app/commands/command-result.ts",
  "src/dashboard/client/commands.ts",
]);

const COMMAND_EXECUTOR = "src/dashboard/app/commands/command-executor.ts";
const DASHBOARD_CLIENT_ADAPTER = "src/dashboard/client/index.ts";
const RUN_LAUNCH_MODEL = "src/dashboard/surfaces/run-start/run-launch-model.ts";
const RUN_START_LIFECYCLE = "src/dashboard/surfaces/run-start/run-start-lifecycle-model.ts";

function sourceFiles(root: string): readonly string[] {
  const absolute = join(REPO_ROOT, root);
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (entry.endsWith(".ts") || entry.endsWith(".tsx")) found.push(path);
    }
  };
  walk(absolute);
  return found;
}

function decidesSettlementAlone(text: string, source?: ts.SourceFile, checker?: ts.TypeChecker, canonical?: ts.Type): boolean {
  const parsed = source ?? ts.createSourceFile("fixture.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const arms = new Map<ts.Symbol | string, Set<string>>();
  function receiverSymbol(expression: ts.Expression, seen = new Set<ts.Symbol>()): ts.Symbol | undefined {
    const symbol = checker?.getSymbolAtLocation(expression);
    if (symbol === undefined || seen.has(symbol)) return symbol;
    seen.add(symbol);
    const declaration = symbol.valueDeclaration;
    if (declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined
      && ts.isIdentifier(declaration.initializer)) return receiverSymbol(declaration.initializer, seen) ?? symbol;
    return symbol;
  }
  function canonicalReceiver(expression: ts.Expression): boolean {
    if (checker === undefined) return true;
    const type = checker.getTypeAtLocation(expression);
    return type !== undefined && canonical !== undefined
      && !(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never))
      && checker.isTypeAssignableTo(type, canonical);
  }
  function visit(node: ts.Node) {
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind)) {
      const access = ts.isPropertyAccessExpression(node.left) ? node.left : ts.isPropertyAccessExpression(node.right) ? node.right : undefined;
      const literal = ts.isStringLiteralLike(node.right) ? node.right : ts.isStringLiteralLike(node.left) ? node.left : undefined;
      if (access?.name.text === "state" && literal !== undefined && ["rejected", "conflict"].includes(literal.text)) {
        if (canonicalReceiver(access.expression)) {
          const key = receiverSymbol(access.expression) ?? access.expression.getText(parsed);
          const found = arms.get(key) ?? new Set<string>();
          found.add(literal.text); arms.set(key, found);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return [...arms.values()].some((found) => found.size === 1);
}

const COMMAND_PROOFS = {
  alias: 'import type { CommandResult as Result } from "../../rules/commands/commands.js"; type Alias = Result; export function bad(result: Alias) { return result.state === "rejected"; }',
  namespace: 'import type * as command from "../../rules/commands/commands.js"; export function bad(result: command.CommandResult) { return result.state === "conflict"; }',
  presentation: 'type CommandResult = { state: "conflict" | "refused" }; export function view(result: CommandResult) { return result.state === "conflict"; }',
  coexist: 'import type { CommandResult } from "../../rules/commands/commands.js"; type Save = { state: "conflict" | "refused" }; export function bad(save: Save, result: CommandResult) { if (save.state === "conflict") return; if (result.state === "rejected") return; }',
  shadow: 'import type { CommandResult } from "../../rules/commands/commands.js"; export function view() { type CommandResult = { state: "conflict" | "refused" }; function local(result: CommandResult) { return result.state === "conflict"; } return local; }',
  scopes: 'import type { CommandResult } from "../../rules/commands/commands.js"; export function first(result: CommandResult) { return result.state === "rejected"; } export function second(result: CommandResult) { return result.state === "conflict"; }',
  aliasedClean: 'import type { CommandResult } from "../../rules/commands/commands.js"; export function view(result: CommandResult) { const alias = result; return result.state === "rejected" || alias.state === "conflict"; }',
  separate: 'import type { CommandResult } from "../../rules/commands/commands.js"; export function bad(first: CommandResult, second: CommandResult) { return first.state === "rejected" || second.state === "conflict"; }',
  clean: 'import type { CommandResult } from "../../rules/commands/commands.js"; export function view(result: CommandResult) { return result.state === "rejected" || result.state === "conflict"; }',
} as const;
let commandAudit: { program: ts.Program; checker: ts.TypeChecker; canonical: ts.Type; outcome: ts.Type } | undefined;
function commandContext() {
  if (commandAudit !== undefined) return commandAudit;
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, jsx: ts.JsxEmit.ReactJSX, strict: true, skipLibCheck: true };
  const virtual = new Map(Object.entries(COMMAND_PROOFS).map(([name, text]) => [resolve(REPO_ROOT, `src/dashboard/guard-proofs/${name}.tsx`), text]));
  const program = createGuardProgram([...sourceFiles(SCAN_ROOT), ...sourceFiles(OUTCOME_FIXTURES), ...virtual.keys()], options, virtual);
  const checker = program.getTypeChecker();
  const declaration = program.getSourceFile(resolve(REPO_ROOT, "src/rules/commands/commands.ts"))?.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === "CommandResult");
  expect(declaration).toBeDefined();
  const canonical = checker.getTypeAtLocation(declaration!);
  const outcomeDeclaration = program.getSourceFile(resolve(REPO_ROOT, COMMAND_EXECUTOR))?.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === "CommandOutcome");
  expect(outcomeDeclaration).toBeDefined();
  const outcome = checker.getTypeAtLocation(outcomeDeclaration!);
  commandAudit = { program, checker, canonical, outcome };
  return commandAudit;
}
function canonicalDecision(path: string): boolean {
  const { program, checker, canonical } = commandContext();
  const source = program.getSourceFile(resolve(REPO_ROOT, path));
  expect(source).toBeDefined();
  return decidesSettlementAlone(source!.text, source, checker, canonical);
}

function canonicalOutcomeDecision(path: string): boolean {
  const { program, checker, outcome } = commandContext();
  const source = program.getSourceFile(resolve(REPO_ROOT, path));
  expect(source).toBeDefined();
  return decidesOutcomeAlone(source!, checker, outcome);
}

function decidesOutcomeAlone(source: ts.SourceFile, checker: ts.TypeChecker, canonical: ts.Type): boolean {
  return findNodes(source, (node): node is ts.BinaryExpression => ts.isBinaryExpression(node)).some((node) => {
    if (![ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(node.operatorToken.kind)) return false;
    const access = ts.isPropertyAccessExpression(node.left) ? node.left : ts.isPropertyAccessExpression(node.right) ? node.right : undefined;
    const literal = ts.isStringLiteralLike(node.right) ? node.right : ts.isStringLiteralLike(node.left) ? node.left : undefined;
    if (access?.name.text !== "kind" || literal?.text !== "uncertain") return false;
    const receiver = checker.getNonNullableType(checker.getTypeAtLocation(access.expression));
    return !(receiver.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never))
      && checker.isTypeAssignableTo(receiver, canonical);
  });
}

function isExecuteCommandCall(node: ts.CallExpression): boolean {
  return ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "executeCommand";
}

function isSettleCommandResultCall(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text === "settleCommandResult";
  if (ts.isPropertyAccessExpression(callee)) {
    if (callee.name.text === "settleCommandResult") return true;
    if (callee.name.text === "then") {
      const fulfillment = node.arguments[0];
      if (fulfillment === undefined) return false;
      return (ts.isIdentifier(fulfillment) && fulfillment.text === "settleCommandResult")
        || (ts.isPropertyAccessExpression(fulfillment) && fulfillment.name.text === "settleCommandResult");
    }
  }
  return false;
}

function countCallSites(source: ts.SourceFile, isMatch: (node: ts.CallExpression) => boolean): number {
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isMatch(node)) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

function foldsFewerCommandsThanItPosts(path: string, text: string): boolean {
  const scriptKind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind);
  const posts = countCallSites(source, isExecuteCommandCall);
  if (posts === 0) return false;
  const settles = countCallSites(source, isSettleCommandResultCall);
  return settles < posts;
}

function isCommandDispatchCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false;
  const member = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text
    : ts.isElementAccessExpression(node.expression) && node.expression.argumentExpression !== undefined
      && ts.isStringLiteralLike(node.expression.argumentExpression)
      ? node.expression.argumentExpression.text : undefined;
  return member === "executeCommand" || member === "executeBulkCommand";
}

function hasOnlyOwnedDispatchCalls(path: string, source: ts.SourceFile): boolean {
  const calls = findNodes(source, isCommandDispatchCall);
  const dispatch = path === COMMAND_EXECUTOR ? methodNamed(source, "dispatch") : undefined;
  return calls.every((call) => {
    const callPath = expressionPath(call.expression);
    return path === COMMAND_EXECUTOR
      ? dispatch !== undefined && isDescendant(call, dispatch)
        && (callPath === "options.scope.client.executeCommand" || callPath === "options.scope.client.executeBulkCommand")
      : path === DASHBOARD_CLIENT_ADAPTER && callPath === "commands.executeCommand";
  });
}

function parseSource(path: string, text = readFileSync(join(REPO_ROOT, path), "utf8")): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

describe("command-result-exhaustive", () => {
  it("binds private outcome checks to canonical outcomes, including aliases and retained attempts", () => {
    for (const name of ["private-copy", "aliased-copy", "retained-copy"] as const) {
      expect(canonicalOutcomeDecision(`${OUTCOME_FIXTURES}/${name}.ts`), name).toBe(true);
    }
    expect(canonicalOutcomeDecision(`${OUTCOME_FIXTURES}/shared-outcome.ts`)).toBe(false);
  });

  it("dashboard surfaces read uncertainty through the shared outcome", () => {
    const owners = new Set([COMMAND_EXECUTOR, "src/dashboard/app/commands/command-outcome.ts"]);
    const offenders = sourceFiles(SCAN_ROOT)
      .map((path) => relative(REPO_ROOT, path).replaceAll("\\", "/"))
      .filter((path) => !owners.has(path))
      .filter(canonicalOutcomeDecision);
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("no dashboard module tests ONE refusal arm and lets the other fall through", () => {
    const offenders = sourceFiles(SCAN_ROOT)
      .map((path) => relative(REPO_ROOT, path))
      .filter((path) => !EXEMPT.has(path))
      .filter(canonicalDecision);
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("the walker SEES the pattern it forbids (negative control)", () => {
    const violating = readFileSync(join(REPO_ROOT, FIXTURE), "utf8");
    expect(decidesSettlementAlone(violating)).toBe(true);

    expect(decidesSettlementAlone(
      'if (result.state === "conflict" || result.state === "rejected") report(result.message);',
    )).toBe(false);

    expect(decidesSettlementAlone(
      'if (result.state !== "conflict" && result.state !== "rejected") return null;',
    )).toBe(false);
  });

  it("binds raw refusal checks to canonical results and each receiver", () => {
    for (const name of ["alias", "namespace", "coexist", "separate", "scopes"] as const) expect(canonicalDecision(`src/dashboard/guard-proofs/${name}.tsx`), name).toBe(true);
    for (const name of ["presentation", "shadow", "clean", "aliasedClean"] as const) expect(canonicalDecision(`src/dashboard/guard-proofs/${name}.tsx`), name).toBe(false);
  });

  it("settles checked transport replies in the shared executor and Run binding", () => {
    const executor = parseSource(COMMAND_EXECUTOR);
    const dispatch = methodNamed(executor, "dispatch");
    const settle = methodNamed(executor, "settle");
    expect(dispatch).toBeDefined();
    expect(settle).toBeDefined();
    expect(hasCheckedSingleSettlement(dispatch!)).toBe(true);
    expect(hasOrderedBulkSettlement(dispatch!)).toBe(true);
    expect(hasRequiredReadbackSettlement(settle!)).toBe(true);

    const launch = parseSource(RUN_LAUNCH_MODEL);
    expect(isRunBindingDelegation(launch)).toBe(true);
    const lifecycle = parseSource(RUN_START_LIFECYCLE);
    expect(callSites(lifecycle, "launchService.submit").some((call) => call.arguments[1]?.getText() === "binding")).toBe(true);
  });

  it("keeps raw dispatch inside the executor and client adapter only", () => {
    const offenders = sourceFiles(SCAN_ROOT)
      .map((absolute) => ({ path: relative(REPO_ROOT, absolute), source: parseSource(relative(REPO_ROOT, absolute)) }))
      .filter(({ path, source }) => !hasOnlyOwnedDispatchCalls(path, source))
      .map(({ path }) => path);
    expect(offenders, offenders.join("\n")).toEqual([]);

    for (const method of ["executeCommand", "executeBulkCommand"] as const) {
      const surfaceDispatch = parseSource("src/dashboard/surfaces/dispatch-fixture.ts", `client.${method}(request);`);
      expect(hasOnlyOwnedDispatchCalls("src/dashboard/surfaces/dispatch-fixture.ts", surfaceDispatch), method).toBe(false);
    }
  });

  it("rejects removed or wrong settlement and readback bypasses", () => {
    const checked = 'async function dispatch(request, options) { return await this.settle(request, checkedCommandResult(request, await options.scope.client.executeCommand(request)), options); }';
    const missingSettle = 'async function dispatch(request, options) { return checkedCommandResult(request, await options.scope.client.executeCommand(request)); }';
    const wrongFold = 'async function dispatch(request, options) { return settleCommandResult(checkedCommandResult(request, await options.scope.client.executeCommand(request))); }';
    expect(hasCheckedSingleSettlement(parseSource("fixture.ts", checked))).toBe(true);
    expect(hasCheckedSingleSettlement(parseSource("fixture.ts", missingSettle))).toBe(false);
    expect(hasCheckedSingleSettlement(parseSource("fixture.ts", wrongFold))).toBe(false);

    const bulk = 'async function dispatch(request, options, commands, outcomes) { const reply = checkedBulkCommandResult(request, await options.scope.client.executeBulkCommand(request)); for (const [index, command] of commands.entries()) { const child = reply.results[index]; outcomes.push(child === undefined ? this.refuse(command.commandId, "not-attempted") : await this.settle(command, child, options)); } }';
    expect(hasOrderedBulkSettlement(parseSource("fixture.ts", bulk))).toBe(true);
    expect(hasOrderedBulkSettlement(parseSource("fixture.ts", bulk.replace("await this.settle(command, child, options)", "child")))).toBe(false);

    const readback = 'async function settle(request, reply, options) { if ("outcome" in reply) { if (reply.outcome === "errored") return { kind: "uncertain" }; if (reply.outcome === "conflict") return { kind: "conflict" }; } if ("state" in reply) { if (reply.state === "conflict") return { kind: "conflict" }; if (reply.state === "rejected") return { kind: "uncertain" }; } try { const readback = await options.readback(request, reply, options.scope); if (readback.state === "matched") return { kind: "confirmed", readback: readback.evidence }; if (readback.state === "conflict") return { kind: "conflict", readback: readback.evidence }; return { kind: "uncertain" }; } catch (cause) { return { kind: "uncertain" }; } }';
    const bypass = readback.replace("await options.readback", "options.readback");
    const prematureConfirmation = readback.replace('if (reply.state === "conflict") return { kind: "conflict" };', 'if (reply.state === "conflict") return { kind: "confirmed", readback: reply };');
    const unmatchedConfirmation = readback.replace('if (readback.state === "matched") return { kind: "confirmed", readback: readback.evidence };', 'if (readback.state !== "matched") return { kind: "confirmed", readback: readback.evidence };');
    expect(hasRequiredReadbackSettlement(parseSource("fixture.ts", readback))).toBe(true);
    expect(hasRequiredReadbackSettlement(parseSource("fixture.ts", bypass))).toBe(false);
    expect(hasRequiredReadbackSettlement(parseSource("fixture.ts", prematureConfirmation))).toBe(false);
    expect(hasRequiredReadbackSettlement(parseSource("fixture.ts", unmatchedConfirmation))).toBe(false);
  });

  it("the call-site walker sees its own violations (negative control)", () => {

    expect(foldsFewerCommandsThanItPosts(
      FIXTURE_UNFOLDED,
      readFileSync(join(REPO_ROOT, FIXTURE_UNFOLDED), "utf8"),
    )).toBe(true);

    expect(foldsFewerCommandsThanItPosts(
      FIXTURE_PARTIAL_FOLD,
      readFileSync(join(REPO_ROOT, FIXTURE_PARTIAL_FOLD), "utf8"),
    )).toBe(true);

    expect(foldsFewerCommandsThanItPosts(
      "fixture.ts",
      'import type { CommandSettlement } from "../app/command-result.js";\n'
      + '// settleCommandResult(result) would settle this, but nothing calls it.\n'
      + 'export function post(client: { executeCommand: (r: unknown) => Promise<CommandSettlement> }, r: unknown) {\n'
      + '  void client.executeCommand(r);\n'
      + '}\n',
    )).toBe(true);

    expect(foldsFewerCommandsThanItPosts(
      "fixture.ts",
      'import { settleCommandResult } from "../app/command-result.js";\n'
      + 'client.executeCommand(a).then((r) => { if (settleCommandResult(r).kind === "refused") stop(); });\n'
      + 'client.executeCommand(b).then((r) => { settleCommandResult(r); });',
    )).toBe(false);

    expect(foldsFewerCommandsThanItPosts(
      "fixture.ts",
      'import { settleCommandResult } from "../app/command-result.js";\n'
      + 'client.executeCommand(a).then(settleCommandResult);\n',
    )).toBe(false);

    expect(foldsFewerCommandsThanItPosts(
      "fixture.ts",
      'client.executeCommand(a).then((res) => console.log(res));\n',
    )).toBe(true);

    expect(foldsFewerCommandsThanItPosts(
      "fixture.ts",
      'import { settleCommandResult } from "../app/command-result.js";\n'
      + 'client.executeCommand(a).then(() => toastSuccess(), settleCommandResult);\n',
    )).toBe(true);

    expect(foldsFewerCommandsThanItPosts("fixture.ts", "export const NOTHING_IS_POSTED = 1;")).toBe(false);
  });

  it("the command-result fold handles every current wire state", () => {
    const source = parseSource("src/dashboard/app/commands/command-result.ts");
    const fold = findNodes(source, (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node)
      && node.name?.text === "settleCommandResult")[0];
    const branches = fold === undefined ? [] : findNodes(fold, (node): node is ts.SwitchStatement => ts.isSwitchStatement(node));
    expect(branches).toHaveLength(1);
    const states = branches[0].caseBlock.clauses.map((clause) => ts.isCaseClause(clause) && ts.isStringLiteralLike(clause.expression)
      ? clause.expression.text : "unexpected");
    expect(states).toEqual(["applied", "already-applied", "confirmation-required", "conflict", "rejected"]);
  });
});
