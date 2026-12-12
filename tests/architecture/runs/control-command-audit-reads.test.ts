import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { DELEGATION_AUDIT_READS, refusalPredicates, type DelegationAuditRead } from "./fixtures/command-audit-read-proofs.js";
import { RECEIPT_QUERIES, withoutCommandAuditReads } from "./helpers/command-audit-read-rules.js";
import { readCommandScopeSources } from "./helpers/control-command-single-path-scope.js";
import { compactSource, isProofExpression, nearestSourceNode, sourceNodes } from "./helpers/control-command-source-nodes.js";

type MutateSource = (node: ts.Node, replacement: string) => string;

function isGuardOf(expression: ts.Node, ownerName: string, guard: string): boolean {
  if (compactSource(expression) !== guard) return false;
  const owner = nearestSourceNode(expression.parent, ts.isFunctionDeclaration);
  let condition = expression;
  while (condition.parent !== undefined && !ts.isIfStatement(condition.parent) && !ts.isFunctionDeclaration(condition.parent)) {
    condition = condition.parent;
  }
  return owner?.name?.text === ownerName && ts.isIfStatement(condition.parent) && condition.parent.expression === condition;
}

function proofOwner(parsed: ts.SourceFile, name: string): { owner: ts.FunctionDeclaration; body: ts.Block } {
  const owner = parsed.statements.filter(ts.isFunctionDeclaration).find(fn => fn.name?.text === name);
  assert.ok(owner?.body);
  return { owner, body: owner.body };
}

function proofInitializer(nodes: readonly ts.Node[], name: string): ts.Expression {
  const binding = nodes.filter(ts.isVariableDeclaration).find(node => ts.isIdentifier(node.name) && node.name.text === name);
  assert.ok(binding?.initializer);
  return binding.initializer;
}

function resumeProofMutants(proofNodes: readonly ts.Node[], spec: DelegationAuditRead, mutate: MutateSource): string[] {
  const mutants: string[] = [];
  for (const guard of refusalPredicates(spec)) {
    const condition = proofNodes.find(node => compactSource(node) === guard); assert.ok(condition);
    const parts = sourceNodes(condition).filter(isProofExpression);
    for (const part of parts) mutants.push(mutate(part, "true"));
  }
  for (const name of Object.keys(spec.bindings ?? {})) {
    mutants.push(mutate(proofInitializer(proofNodes, name), "undefined"));
  }
  for (const proof of spec.calls ?? []) {
    const call = proofNodes.filter(ts.isCallExpression).find(node => compactSource(node) === proof); assert.ok(call);
    mutants.push(mutate(call, "undefined"));
  }
  return mutants;
}

function ocrProofMutants(proofNodes: readonly ts.Node[], spec: DelegationAuditRead, mutate: MutateSource): string[] {
  const mutants: string[] = [];
  for (const name of Object.keys(spec.bindings ?? {})) {
    const initializer = proofInitializer(proofNodes, name);
    mutants.push(mutate(initializer, "undefined"));
    mutants.push(mutate(initializer, "rebuildOcrReviewRecords(record.seed, undefined)"));
    mutants.push(mutate(initializer, "{ records: initialOcrReviewRecords(record.seed) }"));
  }
  return mutants;
}

function workbookProofMutants(parsed: ts.SourceFile, specs: readonly DelegationAuditRead[], mutate: MutateSource): string[] {
  const source = parsed.text;
  const mutants: string[] = [];
  const { owner, body } = proofOwner(parsed, "authenticateOnboardingRosterChoice");
  mutants.push(mutate(owner.parameters[0], "repositories: ForeignRepositories"));
  const repositoryImport = parsed.statements.filter(ts.isImportDeclaration).flatMap(node =>
    node.importClause?.namedBindings !== undefined && ts.isNamedImports(node.importClause.namedBindings)
      ? node.importClause.namedBindings.elements : []).find(binding => binding.name.text === "AuthorityRepositories");
  assert.ok(repositoryImport);
  mutants.push(mutate(repositoryImport, "AuthorityRepositories as ForeignRepositories"));
  for (const spec of specs) {
    const { owner, body } = proofOwner(parsed, spec.owner);
    mutants.push(mutate(owner.parameters[0], "repositories: ForeignRepositories"));
    const proofNodes = sourceNodes(body);
    for (const name of Object.keys(spec.bindings ?? {})) {
      mutants.push(mutate(proofInitializer(proofNodes, name), "undefined"));
    }
  }
  const bindingCall = body.statements.flatMap(statement => {
    if (!ts.isVariableStatement(statement)) return [];
    return statement.declarationList.declarations.flatMap(declaration => declaration.initializer !== undefined
      && declaration.initializer.getText(parsed).replace(/\s+/gu, "") === "onboardingReference(run)" ? [declaration.initializer] : []);
  })[0];
  assert.ok(bindingCall);
  mutants.push(mutate(bindingCall, "foreignReference(run)"));
  mutants.push(source.replace("repositories.commandAudits.findByCommand(gate.commandId)", "aliasedAudits.findByCommand(gate.commandId)"));
  return mutants;
}

function custodyMutants(path: string, source: string): string[] {
  const mutants: string[] = [];
  if (path.endsWith("command-record-row.ts")) {
    const revoked = source.replace("activeRunCommand = undefined;", "void activeRunCommand;");
    mutants.push(revoked);
  }
  if (path.endsWith("delegation-root-authority.ts")) {
    for (const proof of [
      "authenticateRunGateResume(repositories, run, command.requestedBy);",
      "authenticateRunGateResume(repositories, run, source.requestedBy);",
      "validateNativeLifecycleRequest(resumed);",
      "validateNativeLifecycleRequest(parked);",
      "repositories.lifecycleJournal.findGatePark(run.envelope.runId, gate.gateId, gate.expectedVersion)",
    ]) {
      const mutant = source.replaceAll(proof, "undefined");
      mutants.push(mutant);
    }
    const aliased = source.replace("repositories.commandAudits.findByCommand(gate.commandId)",
      "Reflect.get(repositories, 'commandAudits').findByCommand(gate.commandId)");
    mutants.push(aliased);
  }
  if (path.endsWith("ocr-source-service.ts")) {
    const aliased = source.replace("repositories.commandAudits.findByCommand(commandId)", "Reflect.get(repositories, 'commandAudits').findByCommand(commandId)");
    mutants.push(aliased);
    for (const [from, to] of [
      ["function readOcrCommandResult", "export function readOcrCommandResult"],
      ["input.assertCurrent();", "void input;"],
      ["input.database.withAuthorityReadSnapshot", "input.database.withAuthorityTransaction"],
    ]) {
      mutants.push(source.replaceAll(from, to));
    }
  }
  return mutants;
}

function refusalTerms(expression: ts.Expression): ts.Expression[] {
  return ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ? [...refusalTerms(expression.left), ...refusalTerms(expression.right)] : [expression];
}

function replaceGroups(source: string, groups: readonly ts.Expression[], changed: string[][]): string {
  return groups.reduce((mutant, condition, index) =>
    mutant.replace(condition.getText(), () => changed[index].join(" || ")), source);
}

it("rejects every dropped or displaced workbook batch predicate", () => {
  const path = "src/backend/runs/workbook-audit.ts";
  const source = readFileSync(join(REPO_ROOT, path), "utf8");
  const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const scope = readCommandScopeSources();
  assert.ok(!withoutCommandAuditReads(source, path, scope).includes("commandAudits"));
  const specs = DELEGATION_AUDIT_READS[path].filter(spec => spec.ordered !== undefined);
  assert.equal(specs.length, 2);
  for (const spec of specs) {
    const conditions = sourceNodes(proofOwner(parsed, spec.owner).body).filter(ts.isIfStatement).map(node => node.expression);
    const groups = (spec.ordered ?? []).map(guard => {
      const condition = conditions.find(node => compactSource(node) === guard);
      assert.ok(condition);
      return condition;
    });
    const terms = groups.map(group => refusalTerms(group).map(term => term.getText(parsed)));
    assert.equal(terms.flat().length, spec.owner === "batchReferenceSelections" ? 34 : 20);
    for (const [index, group] of terms.entries()) {
      for (const [position, predicate] of group.entries()) {
        const changed = terms.map(values => [...values]);
        changed[index].splice(position, 1);
        const dropped = replaceGroups(source, groups, changed);
        assert.ok(withoutCommandAuditReads(dropped, path, scope).includes("commandAudits"), predicate);
        changed[(index + 1) % groups.length].push(predicate);
        const displaced = replaceGroups(source, groups, changed);
        assert.ok(withoutCommandAuditReads(displaced, path, scope).includes("commandAudits"), predicate);
      }
    }
  }
});

describe("finite native delegation audit read ownership", () => {
  it.each(Object.entries(DELEGATION_AUDIT_READS))("retains exact proof-bound reads and refuses altered authority in %s", (path, specs) => {
    const source = readFileSync(join(REPO_ROOT, path), "utf8");
    const commandSources = readCommandScopeSources();
    assert.ok(!withoutCommandAuditReads(source, path, commandSources).includes("commandAudits"));
    const parsed = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const nodes = sourceNodes(parsed);
    const calls = nodes.filter(ts.isCallExpression).filter(node => ts.isPropertyAccessExpression(node.expression)
      && ts.isPropertyAccessExpression(node.expression.expression) && node.expression.expression.name.text === "commandAudits");
    const expressions = nodes.filter(isProofExpression);
    assert.equal(calls.length, specs.length);
    const mutate = (node: ts.Node, replacement: string) => source.slice(0, node.getStart(parsed)) + replacement + source.slice(node.end);
    const mutants: string[] = [`${source}\nfunction unrelated(repositories: any) { return repositories.commandAudits; }`];
    for (const call of calls) {
      for (const method of ["insert", "get"]) mutants.push(mutate(call, `repositories.commandAudits.${method}(${call.arguments[0].getText(parsed)})`));
      mutants.push(mutate(call.arguments[0], "foreignCommandId"));
      mutants.push(mutate(call, "repositories.commandAudits.findByCommand"));
    }
    for (const spec of specs) {
      for (const guard of refusalPredicates(spec)) {
        const proof = expressions.find(expression => isGuardOf(expression, spec.owner, guard));
        assert.ok(proof, `missing refusal guard ${guard}`);
        mutants.push(mutate(proof, "true"));
      }
    }
    for (const spec of specs.filter(value => value.owner === "authenticateRunGateResume")) {
      mutants.push(...resumeProofMutants(sourceNodes(proofOwner(parsed, spec.owner).body), spec, mutate));
    }
    for (const spec of specs.filter(value => value.owner === "readOcrReviewAuthority")) {
      mutants.push(...ocrProofMutants(sourceNodes(proofOwner(parsed, spec.owner).body), spec, mutate));
    }
    if (path === "src/backend/runs/workbook-audit.ts") mutants.push(...workbookProofMutants(parsed, specs, mutate));
    for (const [index, mutant] of mutants.entries()) {
      assert.notEqual(mutant, source);
      if (mutant.includes("commandAudits")) assert.ok(withoutCommandAuditReads(mutant, path, commandSources).includes("commandAudits"), `proof mutant ${index}`);
    }
    for (const mutant of custodyMutants(path, source)) {
      assert.notEqual(mutant, source);
      assert.ok(withoutCommandAuditReads(mutant, path, commandSources).includes("commandAudits"));
    }
  });
});

describe("control-command-single-path", () => {
  it.each(RECEIPT_QUERIES)("admits only %s's snapshot-bound audit read", path => {
    const commandSources = readCommandScopeSources();
    const source = readFileSync(join(REPO_ROOT, path), "utf8");
    assert.ok(!withoutCommandAuditReads(source, path, commandSources).includes("commandAudits"));
    for (const bad of [
      source.replace("commandAudits.findByCommand(id)", "commandAudits.insert(id)"),
      source.replace("commandAudits.findByCommand(id)", "commandAudits.findByCommand(otherId)"),
      source.replace("database.withAuthorityReadSnapshot", "database.withAuthorityTransaction"),
      source.replace("commandAudits.findByCommand(id)", "commandAudits.get(id)"),
      `${source}\nfunction forged(database: any) { database.authority.commandAudits.insert({}); }`,
      `${source}\nfunction forged(database: any) { return database.authority.commandAudits; }`,
    ]) assert.ok(withoutCommandAuditReads(bad, path, commandSources).includes("commandAudits"), "mutating, aliased or out-of-snapshot audit reach stays visible");
  });
});
