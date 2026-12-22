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
  ["addInitScript", 0], ["executeJavaScript", 0], ["$eval", 1], ["$$eval", 1],
]);

function pageScriptArgument(node: ts.Node) {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  if (ts.isIdentifier(callee) && callee.text === sharePointPort) return node.arguments[2];
  if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return undefined;
  const method = propertyText(callee);
  const position = method === undefined ? undefined : scriptPosition.get(method);
  return position === undefined ? undefined : node.arguments[position];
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

function templateScripts(node: ts.TemplateExpression, checker: ts.TypeChecker, seen: Set<ts.Node>): ts.Node[] {
  const snippets = node.templateSpans.flatMap(({ expression }) => {
    if (!ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression)
      || expression.expression.name.text !== "toString" || expression.arguments.length !== 0) return [];
    return scriptBodies(expression.expression.expression, checker, seen);
  });
  const text = node.head.text + node.templateSpans.map(({ literal }) => `(null)${literal.text}`).join("");
  return [scriptText(text), ...snippets];
}

function scriptBodies(expression: ts.Expression, checker: ts.TypeChecker, seen: Set<ts.Node>): ts.Node[] {
  const node = unwrapped(expression);
  if (seen.has(node)) return [];
  seen.add(node);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return [node];
  if (ts.isStringLiteralLike(node)) return [scriptText(node.text)];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(element => scriptBodies(element, checker, seen));
  if (ts.isTemplateExpression(node)) return templateScripts(node, checker, seen);
  if (isNameWrapper(node) && node.arguments[0]) return scriptBodies(node.arguments[0], checker, seen);
  if (ts.isConditionalExpression(node)) {
    return [...scriptBodies(node.whenTrue, checker, seen), ...scriptBodies(node.whenFalse, checker, seen)];
  }
  const declaration = referencedDeclaration(node, checker);
  if (declaration === undefined) return [];
  if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) return [declaration];
  if (ts.isVariableDeclaration(declaration) && ts.isForOfStatement(declaration.parent.parent)) {
    return scriptBodies(declaration.parent.parent.expression, checker, seen);
  }
  if ((ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) && declaration.initializer) {
    return scriptBodies(declaration.initializer, checker, seen);
  }
  return [];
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

async function compilePageScripts(paths: string[]) {
  const result = await build({
    entryPoints: paths, outbase: ".", outdir: ".page-script-audit", write: false, metafile: true,
    platform: "node", format: "esm", target: "node26", keepNames: true,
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
      const argument = pageScriptArgument(node);
      if (argument === undefined) return;
      const { line } = file.getLineAndCharacterOfPosition(argument.getStart());
      const location = `${name}:${line + 1} (compiled)`;
      checked.push(location);
      const bodies = scriptBodies(argument, checker, new Set());
      const forwardedSharePointPort = name === "src/backend/systems/sharepoint/driver/interpreter.ts" && argument.getText() === "transport";
      if (!bodies.length && !forwardedSharePointPort) violations.push(`${location}: cannot resolve page script ${argument.getText()}`);
      if (bodies.some(containsNameWrapper)) violations.push(`${location}: __name call inside serialized page script`);
    });
  }
  return { checked, violations };
}

it("keeps the esbuild name helper outside serialized page scripts", async () => {
  const paths = gitVisibleFiles(sourceRoots).filter(path => sourceExtension.test(path) && !path.endsWith(".d.ts"));
  const { checked, violations } = auditPageScripts(await compilePageScripts(paths));
  expect(checked.length).toBeGreaterThan(0);
  expect(violations).toEqual([]);
});

it.each([
  ["named inner function", "function child() { return 1; } return child();", true],
  ["object method", "const methods = { child() { return 1; } }; return methods.child();", false],
] as const)("checks esbuild output for %s", async (_label, body, fails) => {
  const source = `function callback() { ${body} } page.evaluate(callback);`;
  const { outputFiles: [output] } = await build({
    stdin: { contents: source }, write: false, format: "esm", target: "node26", keepNames: true,
  });
  if (output === undefined) throw new Error("Missing compiled page-script fixture");
  const name = "/fixture.js";
  const { checked, violations } = auditPageScripts(new Map([[name, { source: name, code: output.text }]]));
  expect(checked).toHaveLength(1);
  expect(violations).toEqual(fails ? [`${checked[0]}: __name call inside serialized page script`] : []);
});
