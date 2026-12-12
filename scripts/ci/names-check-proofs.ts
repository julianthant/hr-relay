import ts from "typescript";

interface Assertion {
  actual: ts.Expression;
  matcher: string;
  expected?: ts.Expression;
}

interface Proof {
  location: string;
  code: string;
  assertion?: Assertion;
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

function named(expression: ts.Expression, name: string): boolean {
  return ts.isIdentifier(expression) && expression.text === name;
}

function assertionOf(call: ts.CallExpression): Assertion | undefined {
  const target = call.expression;
  if (named(target, "assert") && call.arguments.length) {
    return { actual: call.arguments[0], matcher: "assert" };
  }
  if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return;
  const matcher = member(target);
  if (!matcher) return;
  const receiver = target.expression;
  if (named(receiver, "assert") && call.arguments.length) {
    return { actual: call.arguments[0], matcher, expected: call.arguments[1] };
  }
  if (!ts.isCallExpression(receiver) || !named(receiver.expression, "expect") || !receiver.arguments.length) return;
  return { actual: receiver.arguments[0], matcher, expected: call.arguments[0] };
}

function declaration(node: ts.Node, source: ts.SourceFile): boolean {
  if (ts.isInterfaceDeclaration(node)) return node.members.length > 0;
  if (ts.isTypeAliasDeclaration(node)) return !/^(?:unknown|any|\{\s*\})$/u.test(node.type.getText(source));
  return ts.isCallExpression(node) && /lint/u.test(source.fileName) && member(node.expression) === "report" && node.arguments.length > 0;
}

function register(call: ts.CallExpression, visit: (node: ts.Node, inTest: boolean) => void): boolean {
  const kind = registration(call.expression);
  if (!kind) return false;
  if (kind === "disabled") return true;
  const callback = call.arguments.slice(1).find(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
  if (callback) visit(callback.body, kind === "test");
  return true;
}

export function proofs(source: ts.SourceFile): Proof[] {
  const found: Proof[] = [];
  const testFile = /\.test\.tsx?$/u.test(source.fileName);
  function visit(node: ts.Node, inTest: boolean): void {
    if (testFile && ts.isFunctionLike(node)) return;
    if (testFile && ts.isCallExpression(node) && register(node, visit)) return;
    const assertion = inTest && ts.isCallExpression(node) ? assertionOf(node) : undefined;
    if (assertion || declaration(node, source)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const code = assertion
        ? [assertion.actual.getText(source), assertion.matcher, assertion.expected?.getText(source)].join(" ")
        : node.getText(source);
      found.push({ location: `${source.fileName}:${line}`, code, assertion });
    } else ts.forEachChild(node, child => visit(child, inTest));
  }
  visit(source, false);
  return found;
}

function combinedInput(input: ts.Expression): boolean {
  if (!ts.isCallExpression(input) || !named(input.expression, "certifyDamage")) return false;
  const error = input.arguments[0];
  if (!error || !ts.isNewExpression(error) || !named(error.expression, "AggregateError")) return false;
  const errors = error.arguments?.[0];
  return !!errors && ts.isArrayLiteralExpression(errors)
    && errors.elements.filter(item => !ts.isSpreadElement(item) && !ts.isOmittedExpression(item)).length >= 2;
}

function bindingPhase(input: ts.Expression): boolean {
  return ts.isPropertyAccessExpression(input) && input.name.text === "phase" && named(input.expression, "profileBinding");
}

export function checksOutcome(text: string, proof: Proof): boolean {
  const check = proof.assertion;
  if (!check) return true;
  const equality = ["toBe", "toEqual", "toStrictEqual", "strictEqual", "deepStrictEqual"].includes(check.matcher);
  if (/\bcombined failures?\b.*\bcertify damage\b/iu.test(text)) {
    return equality && check.expected?.kind === ts.SyntaxKind.FalseKeyword && combinedInput(check.actual);
  }
  if (/\bat module initiali[sz]ation\b/iu.test(text)) {
    if (/\bprofile binding\b/iu.test(text) && !bindingPhase(check.actual)) return false;
    return equality && !!check.expected && ts.isStringLiteralLike(check.expected)
      && /^module initiali[sz]ation$/iu.test(check.expected.text);
  }
  return true;
}
