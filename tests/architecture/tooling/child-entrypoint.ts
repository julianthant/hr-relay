import { dirname, resolve } from "node:path";
import ts from "typescript";
import { repoRelative, REPO_ROOT } from "../support/helpers/guard-files.js";
import { walkSource } from "./helpers/runner-source-ast.js";
import { parseSource } from "./fixture-capabilities.js";

function shadowsUrl(clause: ts.ImportClause | undefined) {
  return clause?.name?.text === 'URL' || clause?.namedBindings !== undefined
      && (ts.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name.text === 'URL'
        : clause.namedBindings.elements.some(binding => binding.name.text === 'URL'));
}

function childBindings(source: ts.SourceFile) {
  const path = source.fileName;
  const fileUrlNames = new Set<string>();
  const inheritedChildNames = new Set<string>();
  const launcherNames = new Map<string, string>();
  let urlShadowed = false;
  const joinNames = new Set(["join"]);
  function bind(binding: ts.ImportSpecifier, specifier: string, resolved: string, typeOnly: boolean) {
    const symbol = (binding.propertyName ?? binding.name).text;
    if (specifier === "node:path" && symbol === "join") joinNames.add(binding.name.text);
    if (typeOnly || binding.isTypeOnly) return;
    if (resolved === "scripts/dev/relay.js" && symbol === "startRelay") launcherNames.set(binding.name.text, "backendArguments");
    if (resolved === "tests/support/helpers/owned-child.js" && symbol === "startOwnedChild") launcherNames.set(binding.name.text, "args");
    if (resolved === "tests/support/helpers/backend/runtime-lifetime.js" && symbol === "runInheritedRuntimeChild") inheritedChildNames.add(binding.name.text);
    if (specifier === "node:url" && symbol === "fileURLToPath") fileUrlNames.add(binding.name.text);
  }
  for (const declaration of source.statements) {
    if (!ts.isImportDeclaration(declaration) || !ts.isStringLiteral(declaration.moduleSpecifier)) continue;
    const clause = declaration.importClause;
    if (shadowsUrl(clause)) urlShadowed = true;
    const resolved = declaration.moduleSpecifier.text.startsWith(".")
      ? repoRelative(resolve(REPO_ROOT, dirname(path), declaration.moduleSpecifier.text)) : declaration.moduleSpecifier.text;
    if (!clause) continue;
    const bindings = clause.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      bind(binding, declaration.moduleSpecifier.text, resolved, clause.isTypeOnly);
    }
  }
  const declarations = new Map<string, ts.Expression>();
  function collect(node: ts.Node) {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node)
      || ts.isBindingElement(node) || ts.isClassDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node))
      && node.name !== undefined && ts.isIdentifier(node.name)) {
      fileUrlNames.delete(node.name.text);
      inheritedChildNames.delete(node.name.text);
      launcherNames.delete(node.name.text);
      if (node.name.text === 'URL') urlShadowed = true;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) declarations.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  }
  collect(source);
  return { declarations, urlShadowed, fileUrlNames, joinNames, launcherNames, inheritedChildNames };
}

function pathMatcher(source: ts.SourceFile, file: string, bindings: ReturnType<typeof childBindings>) {
  const { declarations, urlShadowed, fileUrlNames, joinNames } = bindings;
  const path = source.fileName;
  function literalPath(node: ts.Expression): boolean {
    if (ts.isNewExpression(node) && node.expression.getText(source) === "URL" && node.arguments?.length === 2) {
      return ts.isStringLiteral(node.arguments[0])
        && repoRelative(resolve(REPO_ROOT, dirname(path), node.arguments[0].text)) === `tests/support/processes/${file}`
        && node.arguments[1].getText(source) === "import.meta.url";
    }
    if (ts.isCallExpression(node) && joinNames.has(node.expression.getText(source)) && node.arguments[0]?.getText(source) === "process.cwd()") {
      const parts = node.arguments.slice(1);
      return parts.length > 0 && parts.every(ts.isStringLiteral) && parts.map((part) => part.text).join("/") === `tests/support/processes/${file}`;
    }
    return false;
  }
  function canonicalPath(node: ts.Expression, seen = new Set<string>()): boolean {
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      seen.add(node.text); const initializer = declarations.get(node.text);
      return initializer !== undefined && canonicalPath(initializer, seen);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && fileUrlNames.has(node.expression.text)) {
      const url = node.arguments[0];
      return !urlShadowed && node.arguments.length === 1 && url !== undefined && ts.isNewExpression(url) && canonicalPath(url);
    }
    return literalPath(node);
  }
  return canonicalPath;
}

export function childEntrypointBound(path: string, text: string, file: string): boolean {
  const source = parseSource(path, text);
  const bindings = childBindings(source);
  const { launcherNames, inheritedChildNames, urlShadowed } = bindings;
  const canonicalPath = pathMatcher(source, file, bindings);
  let bound = false;
  function checkLauncher(node: ts.CallExpression, argumentsProperty: string) {
    const options = node.arguments[0];
    if (!options || !ts.isObjectLiteralExpression(options)) return;
    for (const property of options.properties) {
      if (ts.isPropertyAssignment(property) && property.name.getText(source) === argumentsProperty
        && ts.isArrayLiteralExpression(property.initializer) && property.initializer.elements.some(element => canonicalPath(element))) bound = true;
    }
  }
  function checkPrefix(value: ts.Expression) {
    if (ts.isCallExpression(value) && value.expression.getText(source) === "Object.freeze" && value.arguments[0] !== undefined) value = value.arguments[0];
    if (ts.isArrayLiteralExpression(value) && value.elements.some((element) => canonicalPath(element))) bound = true;
  }
  function checkSpawn(node: ts.CallExpression | ts.NewExpression) {
    if (node.expression.getText(source) === "spawn") {
      const args = node.arguments?.[1];
      if (args !== undefined && ts.isArrayLiteralExpression(args) && args.elements.some((element) => canonicalPath(element))) bound = true;
    } else if (node.arguments?.[0] !== undefined && canonicalPath(node.arguments[0])) bound = true;
  }
  walkSource(source, node => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const argumentsProperty = launcherNames.get(node.expression.text);
      if (argumentsProperty !== undefined) checkLauncher(node, argumentsProperty);
      if (inheritedChildNames.has(node.expression.text) && !urlShadowed
        && node.arguments[1] !== undefined && canonicalPath(node.arguments[1])) bound = true;
    }
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === "prefixArgs") {
      checkPrefix(node.initializer);
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ["fork", "Worker", "spawn"].includes(node.expression.getText(source))) {
      checkSpawn(node);
    }
  });
  return bound;
}
