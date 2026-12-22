import { resolve } from "node:path";
import { build } from "esbuild";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";
import { propertyText, unwrapped, walkSource } from "../tooling/helpers/runner-source-ast.js";

const sourceRoots = ["src", "scripts", "electron"];
const sourceExtension = /\.[cm]?[jt]sx?$/u;
const sharePointPort = "downloadSharePointWorkbook";
const scriptPosition = new Map([
  ["evaluate", 0], ["evaluateHandle", 0], ["evaluateAll", 0], ["waitForFunction", 0],
  ["addInitScript", 0], ["addScriptTag", 0], ["executeJavaScript", 0], ["$eval", 1], ["$$eval", 1],
]);

function pageScriptCall(node: ts.Node) {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  if (ts.isIdentifier(callee) && callee.text === sharePointPort) {
    return { expression: node.arguments[2], method: sharePointPort };
  }
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return undefined;
  const method = propertyText(callee);
  if (method === undefined) return undefined;
  const position = scriptPosition.get(method);
  return position === undefined ? undefined : { expression: node.arguments[position], method };
}

function isNameWrapper(expression: ts.Node): expression is ts.CallExpression {
  return ts.isCallExpression(expression)
    && ts.isIdentifier(expression.expression)
    && /^__name\d*$/u.test(expression.expression.text);
}

function containsNameWrapper(body: ts.Node) {
  let found = false;
  walkSource(body, node => {
    if (isNameWrapper(node)) found = true;
  });
  return found;
}

function referencedDeclaration(node: ts.Expression, checker: ts.TypeChecker) {
  const location = ts.isPropertyAccessExpression(node) ? node.name : node;
  const symbol = checker.getSymbolAtLocation(location);
  if (symbol === undefined) return undefined;
  const resolved = (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
  return resolved.valueDeclaration;
}

function scriptText(text: string) {
  return ts.createSourceFile("page.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

type ScriptParts =
  | { kind: "resolved"; bodies: ts.Node[] }
  | { kind: "unresolved"; expression: ts.Expression };

interface Resolution {
  checker: ts.TypeChecker;
  seen: Set<ts.Node>;
}

function resolved(...bodies: ts.Node[]): ScriptParts {
  return { kind: "resolved", bodies };
}

function combine(parts: ScriptParts[]): ScriptParts {
  const bodies: ts.Node[] = [];
  for (const part of parts) {
    if (part.kind === "unresolved") return part;
    bodies.push(...part.bodies);
  }
  return resolved(...bodies);
}

function templateScripts(node: ts.TemplateExpression, context: Resolution): ScriptParts {
  const text = node.head.text + node.templateSpans.map(({ literal }) => `(null)${literal.text}`).join("");
  return combine([resolved(scriptText(text)), ...node.templateSpans.map(({ expression }) => scriptBodies(expression, context))]);
}

function globalIdentifier(node: ts.Node, name: string, checker: ts.TypeChecker): boolean {
  return ts.isIdentifier(node) && node.text === name && checker.getSymbolAtLocation(node) === undefined;
}

function convertedScript(node: ts.CallExpression, context: Resolution): ScriptParts {
  const callee = node.expression;
  if (globalIdentifier(callee, "String", context.checker) && node.arguments.length === 1) {
    return scriptBodies(node.arguments[0], context);
  }
  if (ts.isPropertyAccessExpression(callee)) {
    if (callee.name.text === "toString" && node.arguments.length === 0) return scriptBodies(callee.expression, context);
    if (callee.name.text === "stringify" && node.arguments.length === 1
      && globalIdentifier(callee.expression, "JSON", context.checker)) return resolved();
  }
  if (isNameWrapper(node) && node.arguments[0]) return scriptBodies(node.arguments[0], context);
  return { kind: "unresolved", expression: node };
}

function boundScript(declaration: ts.Declaration, context: Resolution): ScriptParts | undefined {
  if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) return resolved(declaration);
  if (ts.isPropertyAssignment(declaration)) return scriptBodies(declaration.initializer, context);
  if (!ts.isVariableDeclaration(declaration) || (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0) return undefined;
  if (ts.isForOfStatement(declaration.parent.parent)) return scriptBodies(declaration.parent.parent.expression, context);
  if (declaration.initializer) return scriptBodies(declaration.initializer, context);
}

function declarationScript(node: ts.Expression, context: Resolution): ScriptParts {
  let declaration = referencedDeclaration(node, context.checker);
  if (declaration && ts.isShorthandPropertyAssignment(declaration)) {
    declaration = context.checker.getShorthandAssignmentValueSymbol(declaration)?.valueDeclaration;
  }
  return (declaration && boundScript(declaration, context)) ?? { kind: "unresolved", expression: node };
}

function scriptParts(node: ts.Expression, context: Resolution): ScriptParts {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return resolved(node);
  if (ts.isStringLiteralLike(node)) return resolved(scriptText(node.text));
  if (ts.isArrayLiteralExpression(node)) return combine(node.elements.map(element => scriptBodies(element, context)));
  if (ts.isTemplateExpression(node)) return templateScripts(node, context);
  if (ts.isCallExpression(node)) return convertedScript(node, context);
  if (ts.isConditionalExpression(node)) {
    return combine([scriptBodies(node.whenTrue, context), scriptBodies(node.whenFalse, context)]);
  }
  return declarationScript(node, context);
}

function scriptBodies(expression: ts.Expression, context: Resolution): ScriptParts {
  const node = unwrapped(expression);
  if (context.seen.has(node)) return { kind: "unresolved", expression: node };
  context.seen.add(node);
  try {
    return scriptParts(node, context);
  } finally {
    context.seen.delete(node);
  }
}

function scriptTagParts(argument: ts.Expression, context: Resolution): ScriptParts {
  const options = unwrapped(argument);
  if (!ts.isObjectLiteralExpression(options)) return { kind: "unresolved", expression: options };
  let content: ts.Expression | undefined;
  for (const property of options.properties) {
    if (!property.name || ts.isComputedPropertyName(property.name)) return { kind: "unresolved", expression: options };
    if (!(ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) || property.name.text !== "content") continue;
    if (ts.isPropertyAssignment(property)) content = property.initializer;
    else if (ts.isShorthandPropertyAssignment(property)) content = property.name;
    else return { kind: "unresolved", expression: options };
  }
  return content ? scriptBodies(content, context) : { kind: "unresolved", expression: options };
}

interface CompiledFile {
  source: string;
  code: string;
}

function compiledProgram(files: ReadonlyMap<string, CompiledFile>, entries: string[]) {
  const options: ts.CompilerOptions = {
    allowJs: true, noLib: true, types: [], module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host: ts.CompilerHost = {
    ...ts.createCompilerHost(options),
    getCurrentDirectory: () => "/",
    directoryExists: () => true,
    fileExists: path => files.has(path),
    readFile: path => files.get(path)?.code,
    getSourceFile(path, target) {
      const file = files.get(path);
      return file === undefined ? undefined : ts.createSourceFile(path, file.code, target, true, ts.ScriptKind.JS);
    },
  };
  return ts.createProgram(entries, options, host);
}

async function compilePageScripts(paths: string[], minifySyntax: boolean) {
  const result = await build({
    entryPoints: paths, outbase: ".", outdir: ".page-script-audit", write: false, metafile: true,
    platform: "node", format: "esm", target: "node26", keepNames: true, minifySyntax,
  });
  const outputs = new Map(result.outputFiles.map(file => [file.path, file.text]));
  const files = new Map<string, CompiledFile>();
  for (const [output, { entryPoint }] of Object.entries(result.metafile.outputs)) {
    const code = outputs.get(resolve(output));
    if (entryPoint === undefined || code === undefined) throw new Error(`Missing compiled page-script input for ${output}`);
    files.set(`/${entryPoint.replace(sourceExtension, ".js")}`, { source: entryPoint, code });
  }
  return files;
}

function auditPageScripts(files: ReadonlyMap<string, CompiledFile>) {
  const entries = [...files].filter(([, { code }]) =>
    [sharePointPort, ...scriptPosition.keys()].some(method => code.includes(method))).map(([path]) => path);
  const program = compiledProgram(files, entries);
  const checker = program.getTypeChecker();
  const checked: string[] = [];
  const violations: string[] = [];
  for (const path of entries) {
    const file = program.getSourceFile(path);
    const name = files.get(path)?.source;
    if (file === undefined || name === undefined) throw new Error(`Cannot inspect compiled page scripts in ${path}`);
    walkSource(file, node => {
      const call = pageScriptCall(node);
      if (call === undefined) return;
      const argument = call.expression;
      const { line } = file.getLineAndCharacterOfPosition((argument ?? node).getStart());
      const location = `${name}:${line + 1} (compiled)`;
      checked.push(location);
      const finding = scriptViolation(node, call, name, checker);
      if (finding !== undefined) violations.push(`${location}: ${finding}`);
    });
  }
  return { checked, violations };
}

function scriptViolation(
  node: ts.Node, { expression, method }: NonNullable<ReturnType<typeof pageScriptCall>>, name: string, checker: ts.TypeChecker,
) {
  if (expression === undefined) return `cannot resolve page script ${node.getText()}`;
  if (method === "evaluate" && name === "src/backend/systems/sharepoint/driver/interpreter.ts" && expression.getText() === "transport") {
    return undefined;
  }
  const context = { checker, seen: new Set<ts.Node>() };
  const parts = method === "addScriptTag" ? scriptTagParts(expression, context) : scriptBodies(expression, context);
  if (parts.kind === "unresolved") return `cannot resolve page script ${parts.expression.getText()}`;
  if (parts.bodies.some(containsNameWrapper)) return "__name call inside serialized page script";
}

it("keeps the esbuild name helper outside serialized page scripts", async () => {
  const paths = gitVisibleFiles(sourceRoots).filter(path => sourceExtension.test(path) && !path.endsWith(".d.ts"));
  for (const minifySyntax of [false, true]) {
    const { checked, violations } = auditPageScripts(await compilePageScripts(paths, minifySyntax));
    expect(checked.length).toBeGreaterThan(0);
    expect(violations, `minifySyntax=${minifySyntax}`).toEqual([]);
  }
});

async function auditFixture(source: string) {
  const { outputFiles: [output] } = await build({
    stdin: { contents: source }, write: false, format: "esm", target: "node26", keepNames: true,
  });
  if (output === undefined) throw new Error("Missing compiled page-script fixture");
  const name = "/fixture.js";
  const { checked, violations } = auditPageScripts(new Map([[name, { source: name, code: output.text }]]));
  expect(checked).toHaveLength(1);
  return { location: checked[0], violations };
}

it.each([
  ["named inner function", "function child() { return 1; } return child();", true],
  ["object method", "const methods = { child() { return 1; } }; return methods.child();", false],
] as const)("checks esbuild output for %s", async (_label, body, fails) => {
  const { location, violations } = await auditFixture(`function callback() { ${body} } page.evaluate(callback);`);
  expect(violations).toEqual(fails ? [`${location}: __name call inside serialized page script`] : []);
});

const namedCallback = "function callback() { function child() { return 1; } return child(); }";

it.each([
  ["implicit conversion", 'page.addInitScript(`(${callback})()`);', "__name call inside serialized page script"],
  ["String conversion", 'page.addInitScript(`(${String(callback)})()`);', "__name call inside serialized page script"],
  ["stored toString result", 'const script = callback.toString(); page.addInitScript(`(${script})()`);', "__name call inside serialized page script"],
  ["an unresolved template parameter", 'function send(fn) { page.addInitScript(`(${fn.toString()})()`); }', "cannot resolve page script"],
  ["an unresolved conditional branch", "function send(fn) { page.evaluate(flag ? () => 1 : fn); }", "cannot resolve page script"],
  ["an unresolved array element", "function send(fn) { for (const script of [callback, fn]) page.evaluate(script); }", "cannot resolve page script"],
  ["a mutable binding", "let script = () => 1; script = callback; page.evaluate(script);", "cannot resolve page script"],
  ["script tag content", 'const content = `(${callback})()`; page.addScriptTag({ content });', "__name call inside serialized page script"],
])("audits %s", async (_label, statement, finding) => {
  const { violations } = await auditFixture(`${namedCallback} ${statement}`);
  expect(violations).toHaveLength(1);
  expect(violations[0]).toContain(finding);
});
