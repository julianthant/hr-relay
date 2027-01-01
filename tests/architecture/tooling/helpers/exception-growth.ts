import { createHash } from "node:crypto";
import ts from "typescript";
import { z } from "zod";
import { assertionGrowth, exceptionEntries, moduleEntries, rulings, rulingUrl, type SourceChange } from "./exception-entries.js";

export function auditGrowth(path: string, before: string, after: string, ledger: unknown): string[] {
  if (path.endsWith("/loosened-assertion-rulings.json")) return assertionGrowth(before, after);
  return compareEntries(path, exceptionEntries(path, before), exceptionEntries(path, after), ledger);
}

function syntax(node: ts.Node): string {
  const children = node.getChildren().filter(child => !ts.isJSDoc(child));
  if (!children.length) return JSON.stringify([node.kind, node.getText()]);
  return node.kind + "(" + children.map(syntax).join(",") + ")";
}

function catchSources(path: string, text: string) {
  const sources = new Map<string, { kind: string; hash: string; structure: string }>();
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    if (ts.isTryStatement(node) && node.catchClause) {
      record(node, "try");
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "catch") {
      const handler = node.arguments[0];
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) record(node, "promise");
    }
    ts.forEachChild(node, visit);
  }
  function record(node: ts.Node, kind: string) {
    const hash = createHash("sha256").update(node.getText()).digest("hex");
    sources.set(JSON.stringify([path, kind, hash]), { kind, hash, structure: syntax(node) });
  }
  visit(tree);
  return sources;
}

const catchKey = z.array(z.string()).length(3);

function changedCatches(delta: readonly SourceChange[], pins: Map<string, number>, side: "before" | "after") {
  const paths = new Set([...pins.keys()].map(id => catchKey.parse(JSON.parse(id))[0]));
  return delta.filter(change => paths.has(change.path)).flatMap(change => {
    const source = catchSources(change.path, change[side]);
    const other = catchSources(change.path, side === "before" ? change.after : change.before);
    return [...source].filter(([id]) => pins.has(id) && !other.has(id));
  });
}

export function auditCatchGrowth(path: string, change: { before: string; after: string; delta: readonly SourceChange[] }, ledger: unknown, body?: string) {
  const prior = exceptionEntries(path, change.before);
  const current = exceptionEntries(path, change.after);
  const removed = changedCatches(change.delta, prior, "before").filter(([id]) => !current.has(id));
  const added = changedCatches(change.delta, current, "after").filter(([id]) => !prior.has(id));
  for (const field of ["hash", "structure"] as const) {
    for (const [id, next] of added) {
      if (!current.has(id)) continue;
      const index = removed.findIndex(([key, old]) => prior.get(key) === current.get(id)
        && old.kind === next.kind && old[field] === next[field]);
      if (index < 0) continue;
      removed.splice(index, 1);
      current.delete(id);
    }
  }
  return auditListGrowth({ ...change, path }, ledger, body, { prior, current });
}

export function auditModuleGrowth(before: string, after: string, scope: Parameters<typeof moduleEntries>[2], ledger: unknown) {
  const { prior, current } = moduleEntries(before, after, scope);
  return compareEntries("tests/architecture/tooling/helpers/module-interfaces.json", prior, current, ledger);
}

function compareEntries(path: string, prior: Map<string, number>, current: Map<string, number>, ledger: unknown) {
  const permits = rulings.parse(ledger).filter(row => row.path === path);
  const errors: string[] = [];
  for (const [id, count] of current) {
    const previous = prior.get(id) ?? 0;
    if (count <= previous) continue;
    const message = `${path}: ${id} ${previous} -> ${count}`;
    if (previous && /(?:baseline|ceilings|lazy-import-cycles)\.json$/u.test(path)) {
      errors.push(message + " exceeds an absolute ceiling");
    } else {
      const index = permits.findIndex(row => JSON.stringify(row.key) === id && row.count === count);
      if (index < 0) errors.push(message + " requires a ruling");
      else permits.splice(index, 1);
    }
  }
  return [...errors, ...permits.map(row => path + ": unused ruling " + row.ruling)];
}

function shellEntries(entries: Set<string>, source: string) {
  for (const command of source.split(/[\n;&|]+/u)) {
    const args = command.trim().split(/\s+/u);
    if (args[0] === "npx" && args[1] === "tsx") args.shift();
    if (args[0] !== "node" && args[0] !== "tsx") continue;
    let index = 1;
    while (args[index]?.startsWith("-")) {
      if (["--import", "--require", "-r", "--loader"].includes(args[index])) index++;
      index++;
    }
    if (args[index]) entries.add(args[index].replace(/^["']|["']$/gu, "").replace(/^\.\//u, ""));
  }
}

export function auditInventory(files: readonly string[], registered: string[], commands: string) {
  const entries = new Set<string>();
  shellEntries(entries, commands);
  const missing = new Set(registered);
  const errors: string[] = [];
  for (const path of files) {
    const architecture = path.startsWith("tests/architecture/") && path.endsWith(".test.ts");
    const ci = /^scripts\/ci\/.+\.[cm]?[jt]s$/u.test(path)
      && (entries.has(path) || missing.has(path));
    if ((architecture || ci) && !missing.delete(path)) errors.push(path);
  }
  if (registered.length !== new Set(registered).size) errors.push("Duplicate guard registration");
  return [...errors, ...missing];
}

function importedNames(tree: ts.SourceFile) {
  const names = new Set<string>();
  for (const node of tree.statements) {
    if (!ts.isImportDeclaration(node) || !node.importClause) continue;
    const { name, namedBindings } = node.importClause;
    if (name) names.add(name.text);
    if (!namedBindings) continue;
    if (ts.isNamespaceImport(namedBindings)) names.add(namedBindings.name.text);
    else for (const item of namedBindings.elements) names.add(item.name.text);
  }
  return names;
}

function fixtureExports(tree: ts.SourceFile): string[] {
  const imports = importedNames(tree);
  const findings: string[] = [];
  for (const node of tree.statements) {
    if (ts.isExportAssignment(node) && imports.has(node.expression.getText())) {
      findings.push(node.getText());
    }
    if (!ts.isExportDeclaration(node)) continue;
    const clause = node.exportClause;
    if (!clause || ts.isNamespaceExport(clause)) {
      findings.push(node.getText());
      continue;
    }
    for (const item of clause.elements) {
      const local = (item.propertyName ?? item.name).text;
      if (node.moduleSpecifier || imports.has(local)) findings.push(`${node.moduleSpecifier?.getText() ?? ""}:${item.getText()}`);
    }
  }
  return findings.map(text => "fixture re-export " + text);
}

function statementList(node: ts.Node) {
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseOrDefaultClause(node)) {
    return node.statements;
  }
  return [];
}

function shapeFindings(path: string, source: string) {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const findings = /^tests\/(?:.*\/)?fixtures\//u.test(path) ? fixtureExports(tree) : [];
  const line = (position: number) => tree.getLineAndCharacterOfPosition(position).line;
  const lines = source.split(/\r?\n/u);
  const widths = lines.map(text => text.trimEnd().length);
  function visit(node: ts.Node) {
    let previous: ts.Statement | undefined;
    for (const statement of statementList(node)) {
      if (previous && line(previous.end) === line(statement.getStart())) {
        findings.push("joined statements " + previous.getText() + " " + statement.getText());
      }
      previous = statement;
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isRegularExpressionLiteral(node)) {
      const start = tree.getLineAndCharacterOfPosition(node.getStart());
      const end = tree.getLineAndCharacterOfPosition(node.end);
      if (start.line === end.line) widths[start.line] -= node.getWidth();
      else {
        widths[start.line] -= lines[start.line].trimEnd().length - start.character;
        widths.fill(0, start.line + 1, end.line);
        widths[end.line] -= end.character;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  widths.forEach((width, index) => {
    if (width > 200) findings.push("over 200 code columns " + lines[index]);
  });
  return findings;
}

function consume(findings: string[], finding: string) {
  const index = findings.indexOf(finding);
  if (index < 0) return false;
  findings.splice(index, 1);
  return true;
}

export function auditShapeDelta(changes: readonly SourceChange[]) {
  const removed: string[] = [];
  const additions = changes.flatMap(({ path, before, after }) => {
    const previous = shapeFindings(path, before);
    const added = shapeFindings(path, after).filter(finding => !consume(previous, finding));
    removed.push(...previous.filter(finding => !finding.startsWith("fixture re-export ")));
    return added.map(finding => ({ path, finding }));
  });
  return additions.filter(({ finding }) => !consume(removed, finding)).map(({ path, finding }) => path + ": " + finding);
}

function setInput(node: ts.Expression): ts.Expression {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return setInput(node.expression);
  if (ts.isCallExpression(node) && node.expression.getText() === "Object.freeze" && node.arguments.length === 1) {
    return setInput(node.arguments[0]);
  }
  return node;
}

function listEntries(path: string, source: string) {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const entries = new Map<string, number>();
  const printer = ts.createPrinter({ removeComments: true });
  function record(owner: string[], entry: ts.Node) {
    const text = printer.printNode(ts.EmitHint.Unspecified, entry, tree);
    const key = JSON.stringify(["list", ...owner, text]);
    entries.set(key, (entries.get(key) ?? 0) + 1);
  }
  function visit(node: ts.Node, owner: string[]): void {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isPropertyAssignment(node)) {
      if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, [...owner, "<computed name>"]);
      return visit(node.initializer, [...owner, node.name.getText()]);
    }
    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) record(owner, element);
      return;
    }
    if (ts.isNewExpression(node) && node.expression.getText() === "Set") {
      for (const arg of node.arguments ?? []) {
        const input = setInput(arg);
        if (ts.isArrayLiteralExpression(input)) visit(input, owner);
        else record(owner, input);
      }
      return;
    }
    if (ts.isCallExpression(node) && setInput(node) === node) {
      visit(node.expression, [...owner, "<callee>"]);
      node.arguments.forEach((arg, index) => visit(arg, [...owner, "<argument " + (index + 1) + ">"]));
      return;
    }
    if (ts.isConditionalExpression(node)) {
      [node.condition, node.whenTrue, node.whenFalse].forEach((arm, index) => visit(arm, [...owner, "<branch " + index + ">"]));
      return;
    }
    ts.forEachChild(node, child => visit(child, owner));
  }
  for (const statement of tree.statements) {
    if (ts.isExportAssignment(statement)) visit(statement.expression, ["default"]);
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const name = declaration.name.getText();
      if (path.endsWith("/reviewed-catch-defaults.ts") && name === "REVIEWED_CATCH_DEFAULTS") continue;
      if (declaration.initializer) visit(declaration.initializer, [name]);
    }
  }
  return entries;
}

function approvedLinks(path: string, body: string) {
  const links = new Set<string>();
  for (const line of body.split(/\r?\n/u)) {
    const match = /^(?:[-*] )?`?(tests\/architecture\/\S+?\.tsx?)`?\s+Ruling:\s+(\S+)\s*$/u.exec(line);
    if (match?.[1] === path && rulingUrl.safeParse(match[2]).success) links.add(match[2]);
  }
  return links;
}

export function auditListGrowth(change: SourceChange, ledger: unknown, body?: string, catches?: { prior: Map<string, number>; current: Map<string, number> }) {
  const { path, before, after } = change;
  if (!/^tests\/architecture\/.+\.tsx?$/u.test(path)) return [];
  const prior = listEntries(path, before);
  const current = listEntries(path, after);
  for (const [id, count] of catches?.prior ?? []) prior.set(id, count);
  for (const [id, count] of catches?.current ?? []) current.set(id, count);
  const errors = compareEntries(path, prior, current, ledger);
  if (body !== undefined && [...current].some(([id, count]) => count > (prior.get(id) ?? 0))) {
    const links = approvedLinks(path, body);
    if (!links.size || rulings.parse(ledger).some(row => row.path === path && !links.has(row.ruling))) {
      errors.push(path + " requires a Ruling: link in the PR body");
    }
  }
  return errors;
}
