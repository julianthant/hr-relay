import lazyCycles from "./lazy-import-cycles.json" with { type: "json" };
import { REPO_ROOT } from "../../support/helpers/guard-files.js";
import { createHash } from "node:crypto";
import { REVIEWED_CATCH_DEFAULTS, type ReviewedCatchDefault } from "./reviewed-catch-defaults.js";
import { readFileSync } from "node:fs";
import { basename, extname, relative, resolve } from "node:path";
import ts from "typescript";

import { auditCycles, auditLayering, LAYERING_RATCHET, type LayeringImport } from "./ratchet-imports.js";
import { normalize, parse, parseContent, visit } from "./ratchet-source.js";
import { resolveFiles, type RebuildRatchetAudit, type RebuildRatchetName } from "./ratchet-specs.js";

function isBareDefault(node: ts.Expression): boolean {
  let expression = node;
  while (ts.isParenthesizedExpression(expression)
    || ts.isAsExpression(expression)
    || ts.isSatisfiesExpression(expression)
    || ts.isNonNullExpression(expression)) {
    expression = expression.expression;
  }
  return isDefaultLiteral(expression);
}

function isDefaultLiteral(expression: ts.Expression): boolean {
  return expression.kind === ts.SyntaxKind.NullKeyword
    || expression.kind === ts.SyntaxKind.TrueKeyword
    || expression.kind === ts.SyntaxKind.FalseKeyword
    || (ts.isIdentifier(expression) && expression.text === "undefined")
    || (ts.isNumericLiteral(expression) && expression.text === "0")
    || (ts.isStringLiteral(expression) && expression.text === "")
    || (ts.isArrayLiteralExpression(expression) && expression.elements.length === 0)
    || (ts.isObjectLiteralExpression(expression) && expression.properties.length === 0);
}

function visitHandlerBody(node: ts.Node, callback: (node: ts.Node) => void, root: ts.Node): void {
  callback(node);
  ts.forEachChild(node, (child) => {
    if (child !== root && (ts.isFunctionLike(child) || ts.isCatchClause(child))) return;
    visitHandlerBody(child, callback, root);
  });
}

function defaultUsesInHandler(root: ts.Block): readonly string[] {
  const uses: string[] = [];
  visitHandlerBody(root, (node) => {
    if (ts.isReturnStatement(node) && node.expression && isBareDefault(node.expression)) {
      uses.push("returns");
      return;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && isBareDefault(node.right)) {
      uses.push("assigns");
      return;
    }
    if (ts.isVariableDeclaration(node) && node.initializer && isBareDefault(node.initializer)) {
      uses.push("initializes");
    }
  }, root);
  return uses;
}

interface CatchFinding {
  readonly owner: ts.TryStatement | ts.CallExpression;
  readonly message: string;
}

function catchDefaultFindings(path: string, content: string): readonly CatchFinding[] {
  const findings: CatchFinding[] = [];
  visit(parseContent(path, content), (node) => {
    if (ts.isCatchClause(node)) {
      for (const use of defaultUsesInHandler(node.block)) {
        findings.push({ owner: node.parent, message: `${path}: catch ${use} a bare default` });
      }
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)
      || node.expression.name.text !== "catch") return;
    const handler = node.arguments[0];
    if (!handler || (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler))) return;
    if (ts.isBlock(handler.body)) {
      for (const use of defaultUsesInHandler(handler.body)) {
        findings.push({ owner: node, message: `${path}: promise catch ${use} a bare default` });
      }
    } else if (isBareDefault(handler.body)) {
      findings.push({ owner: node, message: `${path}: promise catch returns a bare default` });
    }
  });
  return findings;
}

export function auditFailLoudCatchDefaults(path: string, content: string): readonly string[] {
  return catchDefaultFindings(path, content).map(finding => finding.message);
}

export function auditReviewedCatchDefaults(
  path: string, content: string, reviewed: ReviewedCatchDefault,
): readonly string[] {
  const findings = catchDefaultFindings(path, content);
  const source = parseContent(path, content);
  const counts = new Map<string, number>();
  for (const owner of new Set(findings.map(finding => finding.owner))) {
    const kind = ts.isTryStatement(owner) ? "try" : "promise";
    const sha256 = createHash("sha256").update(content.slice(owner.getStart(source), owner.end)).digest("hex");
    const key = `${kind}:${sha256}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let matches = true;
  for (const pin of reviewed.statements) {
    const key = `${pin.kind}:${pin.sha256}`;
    if (!Number.isInteger(pin.occurrences) || pin.occurrences <= 0 || counts.get(key) !== pin.occurrences) matches = false;
    counts.delete(key);
  }
  if (matches && counts.size === 0 && findings.length > 0) return [];
  return [
    ...findings.map(finding => finding.message),
    ...(findings.length === 0 ? [`${path}: stale reviewed catch classification`] : []),
    `${path}: reviewed catch source changed; re-review required`,
  ];
}

function auditBareDefaults(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const path = normalize(file);
    const reviewed = REVIEWED_CATCH_DEFAULTS.find(entry => path.endsWith(`/${entry.path}`));
    violations.push(...(reviewed === undefined
      ? auditFailLoudCatchDefaults(path, content)
      : auditReviewedCatchDefaults(path, content, reviewed)));
  }
  return violations;
}

function auditNullish(files: readonly string[]): string[] {
  const roots = new Set(["data", "row", "input", "item", "entry", "record", "payload", "fields", "opts", "args"]);
  const violations: string[] = [];
  for (const file of files) {
    visit(parse(file), (node) => {
      if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken) return;
      let left: ts.Expression = node.left;
      while (ts.isPropertyAccessExpression(left)) left = left.expression;
      const literal = ts.isStringLiteral(node.right)
        || (ts.isNumericLiteral(node.right) && node.right.text === "0")
        || node.right.kind === ts.SyntaxKind.TrueKeyword;
      if (literal && ts.isIdentifier(left) && roots.has(left.text)) {
        violations.push(`${file}: data-shaped nullish literal fallback`);
      }
    });
  }
  return violations;
}

function auditCalls(files: readonly string[], names: ReadonlySet<string>, message: string): string[] {
  const violations: string[] = [];
  for (const file of files) {
    visit(parse(file), (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && names.has(node.expression.name.text)) violations.push(`${file}: ${message}`);
    });
  }
  return violations;
}

function auditInlineSelectors(files: readonly string[]): string[] {
  const methods = new Set(["locator", "getByRole", "getByText", "getByLabel", "getByTestId", "frameLocator"]);
  const violations = auditCalls(files, methods, "raw page/locator call in task implementation");
  for (const file of files) {
    visit(parse(file), (node) => {
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)
        && (node.typeName.text === "Page" || node.typeName.text === "Locator")) {
        violations.push(`${file}: raw page/locator type in task implementation`);
      }
    });
  }
  return violations;
}

function auditEvaluate(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    visit(parse(file), (node) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)
        || !["evaluate", "evaluateAll"].includes(node.expression.name.text)) return;
      const callback = node.arguments[0];
      if (callback && ts.isFunctionExpression(callback) && callback.name) {
        violations.push(`${file}: named evaluated function ${callback.name.text}`);
      }
    });
  }
  return violations;
}

function hasRawControlByte(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return true;
  }
  return false;
}

function auditConventions(files: readonly string[], root: string): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const path = normalize(relative(root, file));
    const name = basename(file, extname(file));
    if (hasRawControlByte(readFileSync(file, "utf8"))) {
      violations.push(`${path}: raw control byte — write the "\\u0000"-style escape so the file stays text to git and grep`);
    }
    if (!path.startsWith("src/dashboard/") && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      violations.push(`${path}: filename is not kebab-case`);
    }
    if (file.endsWith(".tsx") && !path.startsWith("src/dashboard/")) {
      violations.push(`${path}: TSX outside dashboard`);
    }
    visit(parse(file), (node) => {
      if (ts.isExportAssignment(node) && !node.isExportEquals) violations.push(`${path}: default export`);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "console") {
        violations.push(`${path}: console call`);
      }
    });
  }
  return violations;
}

const APP_ICON_FILE = "src/dashboard/surfaces/shell/app-logo.ts";
const APP_ICON_COLORS = /#245d9e|#ffffff/gi;

function auditFrontend(files: readonly string[]): string[] {
  const palette = /\b(?:bg|text|border|ring|from|to|via|fill|stroke)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|100|200|300|400|500|600|700|800|900|950)\b/;
  const hex = /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?\b/;
  const violations: string[] = [];
  for (const file of files) {
    visit(parse(file), (node) => {
      if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
        if (palette.test(node.text)) violations.push(`${file}: palette color class`);
        const allowed = normalize(file).endsWith(APP_ICON_FILE) ? APP_ICON_COLORS : /#4ade80|#fbbf24/gi;
        if (hex.test(node.text.replace(allowed, ""))) violations.push(`${file}: raw hex color`);
        return;
      }
      if (!ts.isJsxSelfClosingElement(node) && !ts.isJsxOpeningElement(node)) return;
      if (node.tagName.getText(node.getSourceFile()) !== "img") return;
      const named = node.attributes.properties.filter(ts.isJsxAttribute);
      const has = (name: string): boolean =>
        named.some((attribute) => ts.isIdentifier(attribute.name) && attribute.name.text === name);
      if (!has("alt")) violations.push(`${file}: image without alt`);
      if (!has("loading")) violations.push(`${file}: image without explicit loading`);
    });
    violations.push(...auditFrontendText(file, readFileSync(file, "utf8")));
  }
  return violations;
}

function auditFrontendText(file: string, text: string): string[] {
  const violations: string[] = [];

  if (/@keyframes\b/.test(text)) violations.push(`${file}: @keyframes is banned in dashboard code`);
  if (/\banimation\s*:/.test(text)) violations.push(`${file}: raw animation property`);
  if (/\banimate-\[[^\]]+\]/.test(text)) violations.push(`${file}: arbitrary animation utility`);
  text.split("\n").forEach((line, index) => {
    if (!/\banimate-(?:spin|pulse|ping|bounce)\b/.test(line)) return;
    if (/\bmotion-safe:animate-(?:spin|pulse|ping|bounce)\b/.test(line)) return;
    if (/\bmotion-reduce:animate-none\b/.test(line)) return;
    violations.push(`${file}:${String(index + 1)}: animate-* without reduced-motion coverage`);
  });

  if (/\bz-\[[^\]]+\]/.test(text)) violations.push(`${file}: arbitrary z-index outside dsLayer`);
  if (/\bflex-shrink-0\b/.test(text)) violations.push(`${file}: flex-shrink-0, use shrink-0`);

  return violations;
}

export function auditRebuildRatchetArm(
  name: RebuildRatchetName, repoRoot: string, layeringRatchet: readonly LayeringImport[] = LAYERING_RATCHET,
  cycles: unknown = resolve(repoRoot) === REPO_ROOT ? lazyCycles : { storage: {}, dashboard: {}, other: {} },
): RebuildRatchetAudit {
  const resolved = resolveFiles(name, repoRoot);
  if (resolved.state === "planned-absent") return resolved;
  const tempRoot = resolve(repoRoot, "src");
  let violations: string[];
  switch (name) {
    case "fail-loud-catch-default": violations = auditBareDefaults(resolved.files); break;
    case "nullish-literal-data-fallback": violations = auditNullish(resolved.files); break;
    case "wait-for-timeout-allowlist": violations = auditCalls(resolved.files, new Set(["waitForTimeout"]), "waitForTimeout is forbidden"); break;
    case "inline-selectors-workflows": violations = auditInlineSelectors(resolved.files); break;
    case "evaluate-named-fn": violations = auditEvaluate(resolved.files); break;
    case "import-cycles":
      violations = auditCycles(resolved.files, tempRoot, cycles);
      break;
    case "control-layering": violations = auditLayering(resolved.files, tempRoot, layeringRatchet); break;
    case "code-conventions": violations = auditConventions(resolved.files, repoRoot); break;
    case "frontend-tailwind-compliance": violations = auditFrontend(resolved.files); break;
  }
  return { ...resolved, violations };
}
