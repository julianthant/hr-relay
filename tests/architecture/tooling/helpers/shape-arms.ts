import { posix, resolve } from "node:path";
import ts from "typescript";
export const SHAPE_ARM_RULES = {
  restTupleParams: "shape/rest-tuple-params",
  failureDefault: "shape/failure-default",
  genericFileName: "shape/generic-file-name",
  valueExports: "shape/value-exports",
  componentHooks: "shape/component-hooks",
  componentProps: "shape/component-props",
  effectHooks: "shape/effect-hooks",
  timerCalls: "shape/timer-calls",
} as const;
export const SHAPE_RULE_FIXES: Readonly<Record<string, string>> = Object.freeze({
  [SHAPE_ARM_RULES.restTupleParams]: "Use an options object for more than four positional parameters.",
  [SHAPE_ARM_RULES.failureDefault]: "Reject missing measurements or results explicitly.",
  [SHAPE_ARM_RULES.effectHooks]: "Derive the value during render, move the subscription behind the shared hook that owns it, or use the store's own timing instead of an effect.",
  [SHAPE_ARM_RULES.timerCalls]: "Derive the value during render, move the timer behind the shared hook that owns it, or use the store's own timing instead of a timer call.",
});

const VALUE_EXPORT_LIMIT = 15;
const COMPONENT_HOOK_LIMIT = 8;
const COMPONENT_PROP_LIMIT = 10;
const REACT_WRAPPERS = new Set(["memo", "forwardRef"]);
const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect"]);
const TIMER_FUNCTIONS = new Set(["setTimeout", "setInterval", "requestAnimationFrame", "requestIdleCallback"]);
const FALLBACK_OPERATORS = new Set([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);

export function hasGenericFileName(file: string): boolean {
  return /^(?:utils|helpers|common|misc|shared|types|constants)(?:\.|$)/u.test(posix.basename(file));
}

export function isValueExportFile(file: string): boolean {
  return file.startsWith("src/")
    && /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file)
    && !/\.d\.[cm]?ts$/u.test(file)
    && !/^src\/(?:models|rules)\//u.test(file)
    && file !== "src/dashboard/ds/ui.tsx";
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => ts.isOmittedExpression(element) ? [] : bindingNames(element.name));
}

function reExportNames(statement: ts.ExportDeclaration): string[] {
  if (statement.isTypeOnly) return [];
  const clause = statement.exportClause;
  if (clause === undefined) {
    const target = statement.moduleSpecifier;
    return target && ts.isStringLiteral(target) ? [`*:${target.text}`] : [];
  }
  if (ts.isNamespaceExport(clause)) return [clause.name.text];
  return clause.elements.filter((element) => !element.isTypeOnly).map((element) => element.name.text);
}

function declaredValueNames(statement: ts.Statement): string[] {
  if (ts.isExportDeclaration(statement)) return reExportNames(statement);
  if (ts.isExportAssignment(statement)) return ["default"];

  const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : [];
  if (!modifiers.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    || modifiers.some(({ kind }) => kind === ts.SyntaxKind.DeclareKeyword)) return [];
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return [];
  if (modifiers.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)) return ["default"];

  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap(({ name }) => bindingNames(name));
  }
  if (ts.isDeclarationStatement(statement) && statement.name) {
    return [statement.name.text];
  }
  return [];
}

export function valueExportExcess(file: string, source: string): number {
  if (!isValueExportFile(file)) return 0;
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const names = new Set(parsed.statements.flatMap(declaredValueNames));
  return Math.max(0, names.size - VALUE_EXPORT_LIMIT);
}

function wrapsExpression(node: ts.Node) {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node);
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  return wrapsExpression(expression) ? unwrapExpression(expression.expression) : expression;
}

export function failureDefaults(file: string, source: string): number {
  let count = 0;
  function visit(node: ts.Node): void {
    if (ts.isBinaryExpression(node) && FALLBACK_OPERATORS.has(node.operatorToken.kind)) {
      const fallback = unwrapExpression(node.right);
      const zero = ts.isNumericLiteral(fallback) && Number(fallback.text) === 0;
      const empty = ts.isArrayLiteralExpression(fallback) && fallback.elements.length === 0;
      if (zero || (empty && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) count++;
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return count;
}

function calledName(expression: ts.Expression): string | undefined {
  const target = unwrapExpression(expression);
  if (ts.isIdentifier(target)) return target.text;
  if (ts.isPropertyAccessExpression(target)) return target.name.text;
  if (ts.isElementAccessExpression(target) && ts.isStringLiteral(target.argumentExpression)) {
    return target.argumentExpression.text;
  }
  return undefined;
}

function componentName(node: ts.SignatureDeclaration): string | undefined {
  let value: ts.Node = node;
  while (wrapsExpression(value.parent) || (ts.isCallExpression(value.parent) && value.parent.arguments[0] === value
    && REACT_WRAPPERS.has(calledName(value.parent.expression) ?? ""))) {
    value = value.parent;
  }
  const name = ts.getNameOfDeclaration(node)
    ?? (ts.isVariableDeclaration(value.parent) ? value.parent.name : undefined);
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}

function constInitializer(expression: ts.Identifier, checker: ts.TypeChecker): ts.Expression | undefined {
  const declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;
  if (declaration && ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const)) {
    return declaration.initializer;
  }
  return undefined;
}

function returnsJsx(expression: ts.Expression, checker: ts.TypeChecker, seen = new Set<ts.Expression>()): boolean {
  const value = unwrapExpression(expression);
  if (seen.has(value)) return false;
  seen.add(value);
  if (ts.isJsxElement(value) || ts.isJsxSelfClosingElement(value) || ts.isJsxFragment(value)) return true;
  if (ts.isConditionalExpression(value)) {
    return returnsJsx(value.whenTrue, checker, seen) || returnsJsx(value.whenFalse, checker, seen);
  }
  if (ts.isBinaryExpression(value)) {
    if (value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return returnsJsx(value.right, checker, seen);
    return FALLBACK_OPERATORS.has(value.operatorToken.kind)
      && (returnsJsx(value.left, checker, seen) || returnsJsx(value.right, checker, seen));
  }
  if (ts.isArrayLiteralExpression(value)) return value.elements.some(element => returnsJsx(element, checker, seen));
  const initializer = ts.isIdentifier(value) ? constInitializer(value, checker) : undefined;
  return initializer !== undefined && returnsJsx(initializer, checker, seen);
}

function componentHookCount(
  body: ts.ConciseBody,
  parameters: readonly ts.ParameterDeclaration[],
  checker: ts.TypeChecker,
): number | undefined {
  let hooks = 0;
  let returnsView = !ts.isBlock(body) && returnsJsx(body, checker);
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node) && calledName(node.expression)?.startsWith("use")) hooks++;
    if (ts.isReturnStatement(node) && node.expression) returnsView ||= returnsJsx(node.expression, checker);
    ts.forEachChild(node, visit);
  }
  parameters.forEach(visit);
  visit(body);
  return returnsView ? hooks : undefined;
}

function componentPropCount(
  parameter: ts.ParameterDeclaration | undefined,
  checker: ts.TypeChecker,
  program: ts.Program,
): number {
  if (!parameter) return 0;
  const parameterType = checker.getTypeAtLocation(parameter);
  const type = checker.getBaseConstraintOfType(parameterType) ?? parameterType;
  const variants = type.isUnion() ? type.types : [type];
  const properties = variants.flatMap(variant => checker.getPropertiesOfType(variant));
  const relayProperties = properties.filter(property => property.declarations?.some(declaration => {
    const source = declaration.getSourceFile();
    return !program.isSourceFileFromExternalLibrary(source) && !program.isSourceFileDefaultLibrary(source);
  }));
  return new Set(relayProperties.map(property => property.getName())).size;
}

function countReactViolations(source: ts.SourceFile, program: ts.Program) {
  const checker = program.getTypeChecker();
  let hooks = 0;
  let props = 0;
  function visit(node: ts.Node): void {
    if (ts.isFunctionLike(node) && "body" in node && node.body && /^[A-Z]/u.test(componentName(node) ?? "")) {
      const hookCount = componentHookCount(node.body, node.parameters, checker);
      if (hookCount !== undefined) {
        if (hookCount > COMPONENT_HOOK_LIMIT) hooks++;
        if (componentPropCount(node.parameters[0], checker, program) > COMPONENT_PROP_LIMIT) props++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { hooks, props };
}

export function reactComponentFindings(cwd: string, files: readonly string[]): Record<string, Record<string, number>> {
  const hookFindings: Record<string, number> = {};
  const propFindings: Record<string, number> = {};
  const dashboard = files.filter(file => file.startsWith("src/dashboard/") && /\.[jt]sx$/u.test(file));
  if (dashboard.length > 0) {
    const program = ts.createProgram(dashboard.map(file => resolve(cwd, file)), {
      allowJs: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: { "@/*": [resolve(cwd, "src/dashboard/*")] },
      strict: true,
      target: ts.ScriptTarget.ES2024,
      types: [],
    });
    for (const file of dashboard) {
      const source = program.getSourceFile(resolve(cwd, file));
      if (!source) throw new Error(`Cannot scan Dashboard component source ${file}.`);
      const { hooks, props } = countReactViolations(source, program);
      if (hooks > 0) hookFindings[file] = hooks;
      if (props > 0) propFindings[file] = props;
    }
  }
  return {
    [SHAPE_ARM_RULES.componentHooks]: hookFindings,
    [SHAPE_ARM_RULES.componentProps]: propFindings,
  };
}

function isDashboardSource(file: string): boolean {
  return file.startsWith("src/dashboard/") && /\.[cm]?[jt]sx?$/u.test(file) && !/\.d\.[cm]?ts$/u.test(file);
}

function countCalls(source: ts.SourceFile, names: ReadonlySet<string>): number {
  let count = 0;
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && names.has(calledName(node.expression) ?? "")) count++;
    ts.forEachChild(node, visit);
  }
  visit(source);
  return count;
}

export function effectAndTimerFindings(
  cwd: string,
  files: readonly string[],
  read: (path: string) => string,
): Record<string, Record<string, number>> {
  const effects: Record<string, number> = {};
  const timers: Record<string, number> = {};
  for (const file of files.filter(isDashboardSource)) {
    const parsed = ts.createSourceFile(file, read(resolve(cwd, file)), ts.ScriptTarget.Latest);
    const effectCount = countCalls(parsed, EFFECT_HOOKS);
    const timerCount = countCalls(parsed, TIMER_FUNCTIONS);
    if (effectCount > 0) effects[file] = effectCount;
    if (timerCount > 0) timers[file] = timerCount;
  }
  return { [SHAPE_ARM_RULES.effectHooks]: effects, [SHAPE_ARM_RULES.timerCalls]: timers };
}

function exceedsRestLimit(node: ts.SignatureDeclaration, checker: ts.TypeChecker): boolean {
  const rest = node.parameters.at(-1);
  if (!rest?.dotDotDotToken || (!rest.type && !ts.isArrayBindingPattern(rest.name))) return false;
  const prefix = node.parameters.length - 1 - Number(node.parameters[0].name.getText() === "this");
  if (!rest.type && ts.isArrayBindingPattern(rest.name) && prefix + rest.name.elements.filter(item => ts.isOmittedExpression(item) || !item.dotDotDotToken).length > 4) return true;
  const type = rest.type ? checker.getTypeFromTypeNode(rest.type) : checker.getTypeAtLocation(rest);
  return (type.isUnion() ? type.types : [type]).some(variant => {
    if (!checker.isTupleType(variant)) return false;
    const length = variant.getProperty("length");
    if (!length) throw new Error(`Missing tuple length for ${rest.getText()}.`);
    const sizes = checker.getTypeOfSymbolAtLocation(length, rest);
    return (sizes.isUnion() ? sizes.types : [sizes]).some(size => size.isNumberLiteral() && prefix + size.value > 4);
  });
}

export function restTupleFindings(cwd: string, files: readonly string[]): Record<string, number> {
  const program = ts.createProgram(files.map(file => resolve(cwd, file)), {
    jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths: { "@/*": [resolve(cwd, "src/dashboard/*")] }, strict: true, target: ts.ScriptTarget.ES2024, types: [],
  });
  const checker = program.getTypeChecker(), findings: Record<string, number> = {};
  for (const file of files) {
    const source = program.getSourceFile(resolve(cwd, file));
    if (!source) throw new Error(`Cannot scan rest parameters in ${file}.`);
    function visit(node: ts.Node): void {
      if (ts.isFunctionLike(node) && "body" in node && node.body && exceedsRestLimit(node, checker)) {
        const key = node.name ? `${file}#${node.name.getText(source)}` : file;
        findings[key] = (findings[key] ?? 0) + 1;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return findings;
}
