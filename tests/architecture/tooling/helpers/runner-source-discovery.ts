import { dirname, join } from "node:path";
import ts from "typescript";
import { normalized, sourceFile, staticSpecifierResolver, walkSource, type RunnerSource } from "./runner-source-ast.js";

type PackageScripts = Readonly<Record<string, string>>;

const LOCAL_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const MAX_EXTERNAL_SOURCE_CLOSURE_FILES = 256;
const MAX_EXTERNAL_SOURCE_CLOSURE_CHARACTERS = 4 * 1024 * 1024;

function packageScriptTokens(scriptName: string, command: string): readonly string[] {
  if (command.trim() === "") {
    throw new Error(`package script ${JSON.stringify(scriptName)} is empty; executable source declarations must be explicit`);
  }
  if (/['"`$\\]/u.test(command)) {
    throw new Error(`package script ${JSON.stringify(scriptName)} uses shell syntax the runner audit cannot statically resolve: ${command}`);
  }
  if (/[;&|<>()\r\n]/u.test(command)) {
    throw new Error(`package script ${JSON.stringify(scriptName)} contains an executable shell chain the runner audit refuses: ${command}`);
  }
  return command.trim().split(/\s+/u);
}

function isViteExecutableToken(token: string): boolean {
  return normalized(token).split("/").at(-1) === "vite";
}

function assertDirectVite(scriptName: string, tokens: readonly string[]): void {
  const viteIndexes = tokens.reduce<number[]>((indexes, token, index) => {
    if (isViteExecutableToken(token)) indexes.push(index);
    return indexes;
  }, []);
  if (viteIndexes.length !== 1) {
    throw new Error(`package script ${JSON.stringify(scriptName)} must declare exactly one direct static vite executable`);
  }
  const [viteIndex] = viteIndexes;
  if (viteIndex !== 0) {
    throw new Error(`package script ${JSON.stringify(scriptName)} invokes vite indirectly; the runner audit requires a direct static vite command`);
  }
}

function declaredViteConfigPath(scriptName: string, command: string): string | undefined {
  if (!command.trim().split(/\s+/u).some(isViteExecutableToken)) return undefined;
  const tokens = packageScriptTokens(scriptName, command);
  assertDirectVite(scriptName, tokens);
  const configIndexes = tokens.reduce<number[]>((indexes, token, index) => {
    if (token === "--config") indexes.push(index);
    return indexes;
  }, []);
  if (configIndexes.length !== 1) {
    throw new Error(`package script ${JSON.stringify(scriptName)} must declare exactly one --config TypeScript module for runner admission auditing`);
  }
  const config = tokens[configIndexes[0] + 1];
  if (config === undefined || config.startsWith("-") || !/\.[cm]?[jt]sx?$/u.test(config)) {
    throw new Error(`package script ${JSON.stringify(scriptName)} has an unresolved --config source path`);
  }
  const path = normalized(config);
  if (path.startsWith("/") || path === ".." || path.startsWith("../")) {
    throw new Error(`package script ${JSON.stringify(scriptName)} declares config outside the repository: ${config}`);
  }
  return path;
}

function isRepoRelative(path: string): boolean {
  return path !== ".." && !path.startsWith("../") && !path.startsWith("/");
}

function missingSource(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  return code === "ENOENT" || error.message === "ENOENT";
}

function localSourceCandidates(importer: string, specifier: string): readonly string[] {
  const raw = normalized(join(dirname(importer), specifier));
  if (!isRepoRelative(raw)) {
    throw new Error(`${importer} imports outside the repository through ${JSON.stringify(specifier)}`);
  }
  if (/[?#]/u.test(raw)) {
    throw new Error(`${importer} has unresolved local import ${JSON.stringify(specifier)}; query/hash source modifiers are not statically admitted`);
  }

  const matchedExtension = LOCAL_SOURCE_EXTENSIONS.find((extension) => raw.endsWith(extension));
  if (matchedExtension !== undefined) {
    const sourceMapped = matchedExtension === ".js" ? `${raw.slice(0, -3)}.ts`
      : matchedExtension === ".jsx" ? `${raw.slice(0, -4)}.tsx`
        : matchedExtension === ".mjs" ? `${raw.slice(0, -4)}.mts`
          : matchedExtension === ".cjs" ? `${raw.slice(0, -4)}.cts`
            : undefined;
    return sourceMapped === undefined ? [raw] : [sourceMapped, raw];
  }
  if (/\.[^/]+$/u.test(raw)) {
    throw new Error(`${importer} has unresolved local import ${JSON.stringify(specifier)}; only executable source modules are admitted`);
  }
  return [
    ...LOCAL_SOURCE_EXTENSIONS.map((extension) => `${raw}${extension}`),
    ...LOCAL_SOURCE_EXTENSIONS.map((extension) => `${raw}/index${extension}`),
  ];
}

function runtimeExportSpecifier(statement: ts.ExportDeclaration): string | undefined {
  if (statement.isTypeOnly || statement.moduleSpecifier === undefined || !ts.isStringLiteralLike(statement.moduleSpecifier)) {
    return undefined;
  }
  const clause = statement.exportClause;
  const hasRuntimeExport = clause === undefined || ts.isNamespaceExport(clause)
    || clause.elements.some((element) => !element.isTypeOnly);
  return hasRuntimeExport ? statement.moduleSpecifier.text : undefined;
}

function statementSpecifier(statement: ts.Statement, path: string): string | undefined {
  if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
    return ts.isStringLiteralLike(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
  }
  if (ts.isExportDeclaration(statement)) return runtimeExportSpecifier(statement);
  if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly
    && ts.isExternalModuleReference(statement.moduleReference)) {
    const specifier = statement.moduleReference.expression;
    if (specifier === undefined || !ts.isStringLiteralLike(specifier)) {
      throw new Error(`${path} has an unresolved import-equals require; executable closure must be static`);
    }
    return specifier.text;
  }
  return undefined;
}

function callSpecifier(
  node: ts.Node,
  source: RunnerSource,
  resolve: (expression: ts.Expression) => string | undefined,
): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const [specifier] = node.arguments;
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return specifier === undefined ? undefined : resolve(specifier);
  }
  if (!(source.path.endsWith(".cts") || source.path.endsWith(".cjs"))
    || !ts.isIdentifier(node.expression) || node.expression.text !== "require") return undefined;
  if (node.arguments.length !== 1 || specifier === undefined || !ts.isStringLiteralLike(specifier)) {
    throw new Error(`${source.path} has an unresolved CommonJS require; executable closure must be static`);
  }
  return specifier.text;
}

function staticLocalSpecifiers(source: RunnerSource): readonly string[] {
  const parsed = sourceFile(source);
  const staticSpecifier = staticSpecifierResolver(parsed);
  const specifiers = new Set<string>();
  const add = (specifier: string | undefined): void => {
    if (specifier !== undefined && (specifier.startsWith(".") || specifier.startsWith("/"))) specifiers.add(specifier);
  };
  for (const statement of parsed.statements) add(statementSpecifier(statement, source.path));
  walkSource(parsed, (node) => add(callSpecifier(node, source, staticSpecifier)));
  return [...specifiers];
}

function externalConfigPaths(scripts: PackageScripts): string[] {
  const paths = new Set<string>();
  for (const [scriptName, command] of Object.entries(scripts)) {
    const config = declaredViteConfigPath(scriptName, command);
    if (config !== undefined && !config.startsWith("src/") && !config.startsWith("scripts/")) {
      paths.add(config);
    }
  }
  if (paths.size === 0) {
    throw new Error("package.json declares no external Vite config module; runner admission scan would be vacuous outside src/scripts");
  }

  return [...paths].sort();
}

type AdmitSource = (path: string, content: string) => RunnerSource;
type ReadSource = (path: string) => string;

function readRoot(path: string, readSource: ReadSource, admit: AdmitSource): RunnerSource {
  try {
    return admit(path, readSource(path));
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`package-declared executable source ${path} could not be read${detail}`, { cause: error });
  }
}

function readLocalImport(
  request: { readonly importer: string; readonly specifier: string; readonly candidates: readonly string[] },
  readSource: ReadSource,
  admit: AdmitSource,
): RunnerSource {
  const { importer, specifier, candidates } = request;
  for (const candidate of candidates) {
    try {
      return admit(candidate, readSource(candidate));
    } catch (error) {
      if (missingSource(error)) continue;
      const detail = error instanceof Error ? `: ${error.message}` : "";
      throw new Error(
        `${importer} local import ${JSON.stringify(specifier)} could not be read${detail}`,
        { cause: error },
      );
    }
  }
  throw new Error(`${importer} has unresolved local import ${JSON.stringify(specifier)}; no repository source module exists`);
}

export function packageDeclaredExternalProductionSources(
  scripts: PackageScripts,
  readSource: ReadSource,
): readonly RunnerSource[] {
  const paths = externalConfigPaths(scripts);
  const sources = new Map<string, RunnerSource>();
  let totalCharacters = 0;
  const admit = (path: string, content: string): RunnerSource => {
    if (sources.size >= MAX_EXTERNAL_SOURCE_CLOSURE_FILES) {
      throw new Error(`package-declared executable source closure exceeds ${String(MAX_EXTERNAL_SOURCE_CLOSURE_FILES)} files`);
    }
    totalCharacters += content.length;
    if (totalCharacters > MAX_EXTERNAL_SOURCE_CLOSURE_CHARACTERS) {
      throw new Error(`package-declared executable source closure exceeds ${String(MAX_EXTERNAL_SOURCE_CLOSURE_CHARACTERS)} characters`);
    }
    const source = { path, content };
    sources.set(path, source);
    return source;
  };
  const queue = paths.map((path) => readRoot(path, readSource, admit));
  for (let index = 0; index < queue.length; index += 1) {
    const source = queue[index];
    if (source === undefined) {
      throw new Error("package-declared executable source closure queue became inconsistent");
    }
    for (const specifier of staticLocalSpecifiers(source)) {
      const candidates = localSourceCandidates(source.path, specifier);
      if (candidates.some((candidate) => sources.has(candidate))) continue;
      queue.push(readLocalImport({ importer: source.path, specifier, candidates }, readSource, admit));
    }
  }
  return [...sources.values()];
}
