import { posix } from "node:path";
import ts from "typescript";
import { parse } from "yaml";
import { z } from "zod";
import { exceptionEntries, rulings } from "./exception-entries.js";

export function auditGrowth(path: string, before: string, after: string, ledger: unknown): string[] {
  const prior = exceptionEntries(path, before);
  const permits = rulings.parse(ledger).filter(row => row.path === path);
  const errors: string[] = [];
  for (const [id, count] of exceptionEntries(path, after)) {
    const previous = prior.get(id) ?? 0;
    if (count <= previous) continue;
    const message = `${path}: ${id} ${previous} -> ${count}`;
    if (previous && /(?:baseline|ceilings)\.json$/u.test(path)) {
      errors.push(message + " exceeds an absolute ceiling");
    } else {
      const index = permits.findIndex(row => JSON.stringify(row.key) === id && row.count === count);
      if (index < 0) errors.push(message + " requires a ruling");
      else permits.splice(index, 1);
    }
  }
  return [...errors, ...permits.map(row => path + ": unused ruling " + row.ruling)];
}

const directory = z.object({ "working-directory": z.string().optional() });
const defaults = z.object({ run: directory.optional() }).optional();
const workflow = z.object({
  defaults,
  jobs: z.record(z.string(), z.object({
    defaults,
    steps: z.array(directory.extend({
      run: z.string().optional(),
      uses: z.string().optional(),
      with: z.object({ script: z.string().optional() }).optional(),
    })).optional(),
  })),
});

function scriptImports(entries: Set<string>, source: string, cwd: string) {
  const tree = ts.createSourceFile("script.js", source, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    const specifier = ts.isImportDeclaration(node) ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
    if (specifier && ts.isStringLiteralLike(specifier)) entries.add(posix.join(cwd, specifier.text));
    if (specifier && ts.isTemplateExpression(specifier) && specifier.templateSpans.length === 1
      && specifier.templateSpans[0].expression.getText() === "process.env.GITHUB_WORKSPACE") {
      entries.add(posix.normalize(specifier.templateSpans[0].literal.text.replace(/^\//u, "")));
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
}

function shellEntries(entries: Set<string>, source: string, cwd: string) {
  for (const command of source.split(/[\n;&|]+/u)) {
    const args = command.trim().split(/\s+/u);
    if (args[0] !== "node" && args[0] !== "tsx") continue;
    let index = 1;
    while (args[index]?.startsWith("-")) {
      if (["--import", "--require", "-r", "--loader"].includes(args[index])) index++;
      index++;
    }
    if (args[index]) entries.add(posix.join(cwd, args[index].replace(/^["']|["']$/gu, "")));
  }
}

function workingDirectory(settings: z.infer<typeof defaults>) {
  return settings?.run?.["working-directory"];
}

function workflowEntries(entries: Set<string>, source: string) {
  const config = workflow.parse(parse(source));
  for (const job of Object.values(config.jobs)) {
    const base = workingDirectory(job.defaults) ?? workingDirectory(config.defaults) ?? ".";
    for (const step of job.steps ?? []) {
      if (step.run) shellEntries(entries, step.run, step["working-directory"] ?? base);
      if (step.uses?.startsWith("actions/github-script@") && step.with?.script) scriptImports(entries, step.with.script, ".");
    }
  }
}

export function auditInventory(files: readonly string[], registered: string[], commands: string, workflows: readonly string[] = []) {
  const entries = new Set<string>();
  shellEntries(entries, commands, ".");
  for (const source of workflows) workflowEntries(entries, source);
  const missing = new Set(registered);
  const errors: string[] = [];
  for (const path of files) {
    const architecture = path.startsWith("tests/architecture/") && path.endsWith(".test.ts");
    const ci = /^scripts\/ci\/.+\.[cm]?[jt]s$/u.test(path)
      && entries.has(path);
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

export function auditShapeChanges(path: string, before: string, after: string): string[] {
  const previous = shapeFindings(path, before);
  return shapeFindings(path, after).filter(finding => {
    const index = previous.indexOf(finding);
    if (index < 0) return true;
    previous.splice(index, 1);
    return false;
  }).map(finding => `${path}: ${finding}`);
}
