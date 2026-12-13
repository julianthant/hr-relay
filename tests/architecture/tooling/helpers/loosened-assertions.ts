import ts from "typescript";
import { z } from "zod";
import { propertyText, sourceFile, walkSource } from "./runner-source-ast.js";

interface AssertionLocation {
  readonly line: string;
  readonly lineNumber: number;
}

interface Assertion extends AssertionLocation {
  readonly fingerprint: string;
  readonly receiver: string;
  readonly matcher: string;
  readonly subsetCount: number;
  readonly hasArgument: boolean;
}

interface TestCase extends AssertionLocation {
  readonly title: string;
  readonly disabled: boolean;
  readonly assertions: readonly Assertion[];
}

interface AssertionViolation extends AssertionLocation {
  readonly path: string;
  readonly title: string;
}

interface Suite {
  readonly titles: readonly string[];
  readonly disabled: boolean;
}

function calleeParts(expression: ts.Expression): string[] {
  if (ts.isIdentifier(expression)) return [expression.text];
  if (ts.isCallExpression(expression)) return calleeParts(expression.expression);
  if (ts.isTaggedTemplateExpression(expression)) return calleeParts(expression.tag);
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    const name = propertyText(expression);
    if (name !== undefined) return [...calleeParts(expression.expression), name];
  }
  return [];
}

function tokens(node: ts.Node, source: ts.SourceFile): string[] {
  if (ts.isJSDoc(node)) return [];
  const children = node.getChildren(source);
  return children.length === 0 ? [node.getText(source)] : children.flatMap(child => tokens(child, source));
}

function location(node: ts.Node, source: ts.SourceFile): AssertionLocation {
  const start = node.getStart(source);
  const { line } = source.getLineAndCharacterOfPosition(start);
  const end = source.text.indexOf("\n", start);
  return {
    line: source.text.slice(source.getPositionOfLineAndCharacter(line, 0), end < 0 ? source.text.length : end).trim(),
    lineNumber: line + 1,
  };
}

function expectationReceiver(expression: ts.Expression): boolean {
  if (ts.isPropertyAccessExpression(expression)) return expectationReceiver(expression.expression);
  if (!ts.isCallExpression(expression)) return false;
  const [root, member] = calleeParts(expression.expression);
  return root === "expect" && (member === undefined || member === "soft" || member === "poll" || member === "element");
}

function subsetCount(args: readonly ts.Expression[]): number {
  let count = 0;
  for (const argument of args) {
    walkSource(argument, node => {
      if (!ts.isCallExpression(node)) return;
      const [root, member] = calleeParts(node.expression);
      if (root === "expect" && member === "objectContaining") count += 1;
    });
  }
  return count;
}

function readAssertion(node: ts.Node, source: ts.SourceFile): Assertion | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return undefined;
  const matcher = propertyText(callee);
  if (matcher === undefined || !expectationReceiver(callee.expression)) return undefined;
  return {
    ...location(ts.isPropertyAccessExpression(callee) ? callee.name : callee, source),
    fingerprint: JSON.stringify(tokens(node, source)),
    receiver: JSON.stringify(tokens(callee.expression, source)),
    matcher,
    subsetCount: subsetCount(node.arguments),
    hasArgument: node.arguments.length > 0,
  };
}

function caseAssertions(body: ts.ConciseBody, source: ts.SourceFile): Assertion[] {
  const assertions: Assertion[] = [];
  walkSource(body, node => {
    const assertion = readAssertion(node, source);
    if (assertion !== undefined) assertions.push(assertion);
  });
  return assertions;
}

function collectCases(node: ts.Node, source: ts.SourceFile, suite: Suite, cases: Map<string, TestCase>): void {
  if (!ts.isCallExpression(node)) {
    ts.forEachChild(node, child => collectCases(child, source, suite, cases));
    return;
  }
  const [root, ...modifiers] = calleeParts(node.expression);
  const [title] = node.arguments;
  const body = node.arguments.find(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))?.body;
  const disabled = suite.disabled || modifiers.includes("skip") || modifiers.includes("todo");
  if (root === "describe" && title !== undefined && body !== undefined) {
    const name = ts.isStringLiteralLike(title) ? title.text : title.getText(source);
    collectCases(body, source, { titles: [...suite.titles, name], disabled }, cases);
    return;
  }
  if ((root === "it" || root === "test") && title !== undefined && ts.isStringLiteralLike(title)) {
    const titles = [...suite.titles, title.text];
    cases.set(JSON.stringify(titles), {
      ...location(node, source),
      title: titles.join(" > "),
      disabled,
      assertions: body === undefined ? [] : caseAssertions(body, source),
    });
    return;
  }
  ts.forEachChild(node, child => collectCases(child, source, suite, cases));
}

function readCases(path: string, content: string): Map<string, TestCase> {
  const source = sourceFile({ path, content });
  const cases = new Map<string, TestCase>();
  collectCases(source, source, { titles: [], disabled: false }, cases);
  return cases;
}

function preservesAssertion(before: Assertion, after: Assertion): boolean {
  if (before.receiver !== after.receiver || before.subsetCount < after.subsetCount) return false;
  if (before.matcher === "toThrow" && before.hasArgument && !after.hasArgument) return false;
  return before.matcher === after.matcher
    || (before.matcher === "toEqual" && after.matcher === "toStrictEqual");
}

function removeMatched(before: readonly Assertion[], remaining: Assertion[], matches: (
  previous: Assertion, candidate: Assertion,
) => boolean): Assertion[] {
  return before.filter(previous => {
    const index = remaining.findIndex(candidate => matches(previous, candidate));
    if (index === -1) return true;
    remaining.splice(index, 1);
    return false;
  });
}

function lostAssertions(before: TestCase, after: TestCase): readonly AssertionLocation[] {
  if (!before.disabled && after.disabled) return [before];
  const remaining = [...after.assertions];
  const edited = removeMatched(before.assertions, remaining, (a, b) => a.fingerprint === b.fingerprint);
  return removeMatched(edited, remaining, preservesAssertion);
}

export function findLoosenedAssertions(path: string, before: string, after: string): AssertionViolation[] {
  if (before === after || before === "" || after === "") return [];
  const headCases = readCases(path, after);
  const violations: AssertionViolation[] = [];
  for (const [key, previous] of readCases(path, before)) {
    const current = headCases.get(key);
    if (current === undefined) continue;
    for (const { line, lineNumber } of lostAssertions(previous, current)) {
      violations.push({ path, title: previous.title, line, lineNumber });
    }
  }
  return violations;
}

const rulingLedger = z.array(z.strictObject({
  path: z.string().regex(/^tests\/.+\.test\.tsx?$/u),
  title: z.string().min(1),
  line: z.string().min(1),
  ruling: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*#issuecomment-[1-9]\d*$/u),
}));

export function formatViolation({ path, title, line, lineNumber }: AssertionViolation): string {
  return `${path}:${lineNumber} [${title}] removed or weakened: ${line}`;
}

export function checkRulings(
  changedPaths: ReadonlySet<string>,
  violations: readonly AssertionViolation[],
  text: string,
): string[] {
  const ledger = rulingLedger.safeParse(JSON.parse(text));
  if (!ledger.success) throw new Error(`Invalid loosened-assertion ruling ledger: ${ledger.error.message}`);
  const remaining = [...violations];
  const problems: string[] = [];
  for (const { path, title, line, ruling } of ledger.data) {
    if (!changedPaths.has(path)) continue;
    const index = remaining.findIndex(violation =>
      violation.path === path && violation.title === title && violation.line === line);
    if (index === -1) problems.push(`Unused assertion ruling for ${path} [${title}] ${line} (${ruling})`);
    else remaining.splice(index, 1);
  }
  return [...problems, ...remaining.map(formatViolation)];
}
