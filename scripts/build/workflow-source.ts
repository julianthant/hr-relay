import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

type Reference = { specifier: string; typeOnly: boolean };
type ModuleScan = { references: Reference[]; violations: string[] };
type ClosureSource = ModuleScan & { path: string; sha256: string };

export function normalizeSourcePath(path: string): string {
  return path.split("\\").join("/");
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function moduleArgument(node: ts.Node) {
  if (ts.isImportDeclaration(node)) return { target: node.moduleSpecifier, typeOnly: node.importClause?.isTypeOnly === true };
  if (ts.isExportDeclaration(node) && node.moduleSpecifier) return { target: node.moduleSpecifier, typeOnly: node.isTypeOnly };
  if (ts.isImportTypeNode(node)) {
    return { target: ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument, typeOnly: true };
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return { target: node.arguments[0], typeOnly: false };
  }
  return undefined;
}

function requireArgument(node: ts.Node) {
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
    return node.arguments[0];
  }
  return undefined;
}

function binaryTargets(node: ts.BinaryExpression) {
  const operator = node.operatorToken.kind;
  if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
    return [node.left, node.right];
  }
  if (operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.CommaToken
    || operator === ts.SyntaxKind.EqualsToken || operator === ts.SyntaxKind.BarBarEqualsToken
    || operator === ts.SyntaxKind.QuestionQuestionEqualsToken || operator === ts.SyntaxKind.AmpersandAmpersandEqualsToken) {
    return [node.right];
  }
  return [];
}

function outsideTargets(node: ts.Node, typeOnly: boolean, references: Reference[]): void {
  if (ts.isStringLiteralLike(node)) references.push({ specifier: node.text, typeOnly });
  else if (ts.isParenthesizedExpression(node) || ts.isAssertionExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) {
    outsideTargets(node.expression, typeOnly, references);
  } else if (ts.isConditionalExpression(node)) {
    outsideTargets(node.whenTrue, typeOnly, references);
    outsideTargets(node.whenFalse, typeOnly, references);
  } else if (ts.isParenthesizedTypeNode(node)) {
    outsideTargets(node.type, typeOnly, references);
  } else if (ts.isLiteralTypeNode(node)) {
    outsideTargets(node.literal, typeOnly, references);
  } else if (ts.isBinaryExpression(node)) {
    for (const target of binaryTargets(node)) outsideTargets(target, typeOnly, references);
  }
}

export function moduleReferences(path: string, content: string): ModuleScan {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest);
  const workflow = path.startsWith("src/workflows/");
  const references: Reference[] = [];
  const violations: string[] = [];
  function visit(node: ts.Node): void {
    const argument = moduleArgument(node);
    const target = argument ? argument.target : requireArgument(node);
    if (argument && target && ts.isStringLiteral(target)) {
      references.push({ specifier: target.text, typeOnly: argument.typeOnly });
    } else if (argument || target) {
      if (workflow) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        violations.push(`${path}:${line}: module reference must be a bare string literal`);
      } else if (target) {
        outsideTargets(target, argument?.typeOnly === true, references);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { references, violations };
}

function resolveSource(fromFile: string, specifier: string): string {
  const base = resolve(fromFile, "..", specifier);
  const candidates = specifier.endsWith(".js")
    ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`]
    : [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(`source closure cannot resolve "${specifier}" from ${fromFile}`);
  }
  return found;
}

const closureSources = new Map<string, { content: string; source: ClosureSource }>();

export function collectSourceClosure(repoRoot: string, entry: string): readonly ClosureSource[] {
  const seen = new Set<string>();
  const sources: ClosureSource[] = [];
  const pending = [resolve(entry)];
  while (pending.length > 0) {
    const file = pending.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    const content = readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
    let cached = closureSources.get(file);
    const path = normalizeSourcePath(relative(repoRoot, file));
    if (cached?.content !== content || cached.source.path !== path) {
      const { references, violations } = moduleReferences(path, content);
      cached = { content, source: { path, sha256: sha256(content), references, violations } };
      closureSources.set(file, cached);
    }
    sources.push(cached.source);
    for (const { specifier } of cached.source.references) {
      if (specifier.startsWith(".")) pending.push(resolveSource(file, specifier));
    }
  }
  return sources.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

export function declaredWorkflowId(entry: string): string {
  const source = ts.createSourceFile(
    entry, readFileSync(entry, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ids: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const specIndex = node.expression.text === "defineWorkflowDescriptor"
        || node.expression.text === "defineWorkflow"
        || node.expression.text === "defineStep"
        ? 0
        : undefined;
      let spec = specIndex === undefined ? undefined : node.arguments[specIndex];
      if (node.expression.text === "defineStep" && spec !== undefined && ts.isObjectLiteralExpression(spec)) {
        const proof = spec.properties.find(property => ts.isPropertyAssignment(property)
          && property.name.getText(source) === "proof");
        spec = proof !== undefined && ts.isPropertyAssignment(proof) ? proof.initializer : undefined;
      }
      if (spec !== undefined && ts.isObjectLiteralExpression(spec)) {
        for (const property of spec.properties) {
          if (ts.isPropertyAssignment(property)
            && ts.isIdentifier(property.name)
            && property.name.text === "id"
            && ts.isStringLiteral(property.initializer)) {
            ids.push(property.initializer.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  const [only] = ids;
  if (ids.length !== 1 || only === undefined) {
    throw new Error(
      `workflow source needs exactly one string-literal descriptor id in ${entry}; found ${String(ids.length)}`,
    );
  }
  return only;
}
