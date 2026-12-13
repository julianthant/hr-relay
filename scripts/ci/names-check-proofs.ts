import ts from "typescript";

interface Proof {
  reference: string;
  code: string;
}

function member(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}

function enabled(call: ts.CallExpression): boolean {
  const modifier = member(call.expression);
  const condition = call.arguments[0]?.kind;
  if (modifier === "skipIf") return condition === ts.SyntaxKind.FalseKeyword;
  if (modifier === "runIf") return condition === ts.SyntaxKind.TrueKeyword;
  return true;
}

function registration(expression: ts.Expression): "test" | "suite" | "disabled" | undefined {
  let target = expression;
  let active = true;
  while (!ts.isIdentifier(target)) {
    if (ts.isCallExpression(target)) {
      if (!enabled(target)) active = false;
      target = target.expression;
    } else if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
      const modifier = member(target);
      if (!modifier || ["skip", "todo", "fails"].includes(modifier)) active = false;
      target = target.expression;
    } else if (ts.isTaggedTemplateExpression(target)) target = target.tag;
    else return;
  }
  if (target.text === "it" || target.text === "test") return active ? "test" : "disabled";
  if (target.text === "describe" || target.text === "suite") return active ? "suite" : "disabled";
}

function lintProofs(path: string, text: string): Proof[] {
  if (!text.trim()) return [];
  const config: unknown = JSON.parse(text);
  function rules(section: unknown): Proof[] {
    if (!section || typeof section !== "object" || !("rules" in section)) return [];
    if (!section.rules || typeof section.rules !== "object") return [];
    return Object.entries(section.rules).flatMap(([id, value]) => {
      const severity: unknown = Array.isArray(value) ? value[0] : value;
      if (severity !== "error" && severity !== "warn" && severity !== 1 && severity !== 2) return [];
      return [{ reference: `lint ${path} | ${id}`, code: JSON.stringify(value) }];
    });
  }
  const overrides: unknown[] = config && typeof config === "object" && "overrides" in config && Array.isArray(config.overrides)
    ? config.overrides : [];
  return [...rules(config), ...overrides.flatMap(rules)];
}

function caseTitle(call: ts.CallExpression): string | undefined {
  const title = call.arguments[0];
  if (!title || !ts.isStringLiteralLike(title) || !title.text.trim()) return;
  const callback = call.arguments.slice(1).find(arg =>
    ts.isArrowFunction(arg) || ts.isFunctionExpression(arg) || ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg));
  if (callback) return title.text;
}

export function proofs(source: ts.SourceFile): Proof[] {
  const path = source.fileName;
  if (path.endsWith(".json")) return lintProofs(path, source.text);
  const found: Proof[] = [];
  const testFile = /\.test\.tsx?$/u.test(path);
  function visit(node: ts.Node): void {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      found.push({ reference: `type ${path} | ${node.name.text}`, code: node.getText(source) });
      return;
    }
    if (testFile && ts.isFunctionLike(node)) return;
    if (testFile && ts.isCallExpression(node)) {
      const kind = registration(node.expression);
      if (kind === "disabled") return;
      if (kind === "suite") {
        const callback = node.arguments.find(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
        if (callback) visit(callback.body);
        return;
      }
      if (kind === "test") {
        const title = caseTitle(node);
        if (title) found.push({ reference: `test ${path} | ${title}`, code: node.getText(source) });
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}
