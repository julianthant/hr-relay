import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../support/helpers/guard-files.js";

export const PREVIEW_ROOT = "src/backend/app/bootstrap/preview-dashboard.ts";
// The Node thread constructor, recognized by its module so another class named Worker is not one.
export const NODE_WORKER = "node:worker_threads Worker";
// Calls that construct a credential store, a browser or a worker. Importing their modules is allowed.
const CONSTRUCTORS = new Set([
  "createCredentialStore", "createCanonicalCredentials", "createChatGptCredentialRepository", "createDuoCredentialStore",
  "launchPersistentContext", "createCommandBrowserManager", "createWorkerPool", "composeWorkerPool", "realWorkerProcessSpawner",
  "composeOwnedWorkerRuntime", NODE_WORKER,
]);

export type ReadSource = (path: string) => string | undefined;
interface Effects { readonly loads: string[]; readonly calls: string[] }
// Owners by name, value imports by local name to [module, exported name], re-exported and imported modules, package-imported names.
interface ModuleFacts { readonly blocks: Map<string, Effects>; readonly imports: Map<string, readonly [string, string]>;
  readonly reexports: string[]; readonly related: string[]; readonly packages: Set<string>; readonly renamed: Map<string, readonly [string, string]> }
const AT_LOAD = "";
// A member call is recorded with a leading dot: `x.run()` is ".run".
const MEMBER = ".";

export function repositorySource(path: string): string | undefined {
  return existsSync(join(REPO_ROOT, path)) ? readFileSync(join(REPO_ROOT, path), "utf8") : undefined;
}

function relativeModule(from: string, specifier: ts.Expression | undefined): string[] {
  if (specifier === undefined || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(".")) return [];
  return [relative(REPO_ROOT, resolve(REPO_ROOT, dirname(from), specifier.text.replace(/\.js$/u, ".ts"))).replaceAll("\\", "/")];
}

function calledName(callee: ts.Expression): string | undefined {
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? `${MEMBER}${callee.name.text}` : undefined;
}

function functionName(node: ts.Node): string | undefined {
  if (!ts.isFunctionLike(node)) return undefined;
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isConstructorDeclaration(node) && ts.isClassLike(parent)) return parent.name?.text;
  // A private-named member owns its calls under that name, so only a call to the member activates them.
  return node.name !== undefined && (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name)) ? node.name.text : undefined;
}

function effectsFor(blocks: Map<string, Effects>, owner: string): Effects {
  const known = blocks.get(owner);
  if (known !== undefined) return known;
  const effects: Effects = { loads: [], calls: [] };
  blocks.set(owner, effects);
  return effects;
}

function recordImport(path: string, node: ts.ImportDeclaration, facts: ModuleFacts): void {
  const [source] = relativeModule(path, node.moduleSpecifier);
  if (source !== undefined) facts.related.push(source);
  if (node.importClause?.isTypeOnly === true) return;
  const { blocks } = facts;
  if (source !== undefined) effectsFor(blocks, AT_LOAD).loads.push(source);
  recordBindings(node, facts, source);
}

function recordBindings(node: ts.ImportDeclaration, facts: ModuleFacts, source: string | undefined): void {
  const { blocks } = facts;
  const threads = ts.isStringLiteralLike(node.moduleSpecifier) && /^(?:node:)?worker_threads$/u.test(node.moduleSpecifier.text);
  const bindings = node.importClause?.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) {
    if (threads) effectsFor(blocks, "Worker").calls.push(NODE_WORKER);
    return;
  }
  for (const binding of bindings.elements) {
    if (binding.isTypeOnly) continue;
    const imported = (binding.propertyName ?? binding.name).text;
    if (source === undefined) facts.packages.add(binding.name.text); else facts.imports.set(binding.name.text, [source, imported]);
    if (threads && imported === "Worker") effectsFor(blocks, binding.name.text).calls.push(NODE_WORKER);
    else if (binding.propertyName !== undefined) effectsFor(blocks, binding.name.text).calls.push(imported);
  }
}

type NodeTest = (node: ts.Node) => boolean;
const NAME_HOLDERS: readonly NodeTest[] = [ts.isImportSpecifier, ts.isImportClause, ts.isNamespaceImport, ts.isExportSpecifier,
  ts.isPropertyAccessExpression, ts.isQualifiedName, ts.isTypeReferenceNode, ts.isTypeQueryNode];
const NAMED_DECLARATIONS: readonly NodeTest[] = [ts.isFunctionDeclaration, ts.isVariableDeclaration, ts.isParameter, ts.isBindingElement,
  ts.isClassDeclaration, ts.isMethodDeclaration, ts.isPropertyDeclaration, ts.isPropertyAssignment, ts.isFunctionExpression];
const VALUE_WRAPPERS: readonly NodeTest[] = [ts.isObjectLiteralExpression, ts.isArrayLiteralExpression, ts.isPropertyAssignment,
  ts.isShorthandPropertyAssignment, ts.isSpreadElement, ts.isParenthesizedExpression];

const DECLARATION_NAME = (node: ts.Identifier): boolean => {
  const parent = node.parent;
  if (NAME_HOLDERS.some(test => test(parent))) return true;
  return NAMED_DECLARATIONS.some(test => test(parent)) && "name" in parent && parent.name === node;
};

// A function value flows somewhere it can run: a call argument, a return, an arrow body or an assignment, possibly inside an object or array.
function flowsToRun(node: ts.Node): boolean {
  let current = node;
  while (VALUE_WRAPPERS.some(test => test(current.parent))) current = current.parent;
  const parent = current.parent;
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== current) return true;
  if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === current)) return true;
  // A local inside a function holds the value for a later call; a top-level declaration alone runs nothing.
  if (ts.isVariableDeclaration(parent) && parent.initializer === current && ts.findAncestor(parent, ts.isFunctionLike) !== undefined) return true;
  return ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === current;
}

function bindsName(name: ts.BindingName, text: string): boolean {
  return ts.isIdentifier(name) ? name.text === text : name.elements.some(element => !ts.isOmittedExpression(element) && bindsName(element.name, text));
}

// A parameter of an enclosing function shadows any module function of the same name.
function parameterShadows(node: ts.Identifier): boolean {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (ts.isFunctionLike(current) && current.parameters.some(parameter => bindsName(parameter.name, node.text))) return true;
  }
  return false;
}

interface ModuleNames { readonly functions: Set<string>; readonly locals: Set<string>; readonly namespaces: Set<string>; readonly aliases: Map<string, ts.Expression>;
  readonly dynamic: Map<string, readonly [ts.Expression, string]> }

// The specifier of `import(...)` or `await import(...)`.
function dynamicSpecifier(value: ts.Expression | undefined): ts.Expression | undefined {
  const call = value !== undefined && ts.isAwaitExpression(value) ? value.expression : value;
  return call !== undefined && ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword ? call.arguments[0] : undefined;
}

function collectImport(clause: ts.ImportClause, names: ModuleNames): void {
  if (clause.isTypeOnly) return;
  if (clause.name !== undefined) names.functions.add(clause.name.text);
  const bindings = clause.namedBindings;
  if (bindings !== undefined && ts.isNamespaceImport(bindings)) names.namespaces.add(bindings.name.text);
  for (const binding of bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements : []) {
    if (!binding.isTypeOnly) names.functions.add(binding.name.text);
  }
}

// A member of another value (`const request = audit.request`) is a local, not a function alias.
function namespaceMember(value: ts.Expression, names: ModuleNames): boolean {
  return ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) && names.namespaces.has(value.expression.text);
}

function collectVariable(name: ts.Identifier, value: ts.Expression | undefined, names: ModuleNames): void {
  if (value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value))) names.functions.add(name.text);
  else if (value !== undefined && (ts.isIdentifier(value) || namespaceMember(value, names))) names.aliases.set(name.text, value);
  else names.locals.add(name.text);
}

// Destructuring a namespace or dynamic import binds its export; destructuring any other value binds a local.
function collectBinding(node: ts.BindingElement, name: ts.Identifier, names: ModuleNames): void {
  const declaration = node.parent.parent;
  const source = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  const exported = node.propertyName !== undefined && ts.isIdentifier(node.propertyName) ? node.propertyName.text : name.text;
  const specifier = dynamicSpecifier(source);
  if (specifier !== undefined) { names.functions.add(name.text); names.dynamic.set(name.text, [specifier, exported]); return; }
  if (source === undefined || !ts.isIdentifier(source) || !names.namespaces.has(source.text)) {
    if (!ts.isParameter(declaration)) names.locals.add(name.text);
    return;
  }
  names.aliases.set(name.text, node.propertyName !== undefined && ts.isIdentifier(node.propertyName) ? node.propertyName : name);
}

// A bare name activates a function only when the module declares or imports it; a local bound to another value activates
// nothing, and an undeclared global still matches by name. Aliases and namespace destructuring resolve to their source.
function moduleScope(source: ts.SourceFile) {
  const names: ModuleNames = { functions: new Set(), locals: new Set(), namespaces: new Set(), aliases: new Map(), dynamic: new Map() };
  const collect = (node: ts.Node): void => {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name !== undefined) names.functions.add(node.name.text);
    else if (ts.isImportClause(node)) collectImport(node, names);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) collectVariable(node.name, node.initializer, names);
    else if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) collectBinding(node, node.name, names);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const resolve = (name: string, seen: ReadonlySet<string> = new Set()): string | undefined => {
    // A module function or import wins over a same-named local alias in some other function.
    if (names.functions.has(name)) return name;
    const alias = names.aliases.get(name);
    if (alias !== undefined && !seen.has(name)) return ts.isIdentifier(alias) && alias.text !== name ? resolve(alias.text, new Set([...seen, name])) : calledName(alias);
    return names.locals.has(name) ? undefined : name;
  };
  return { resolve, dynamic: names.dynamic, declares: (name: string) => names.functions.has(name) || names.aliases.has(name) };
}

type Scope = ReturnType<typeof moduleScope>;

function recordCall(path: string, node: ts.CallExpression | ts.NewExpression, scope: Scope, effects: Effects): void {
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) effects.loads.push(...relativeModule(path, node.arguments?.[0]));
  const bare = ts.isIdentifier(node.expression) ? node.expression : undefined;
  const name = bare === undefined ? calledName(node.expression) : parameterShadows(bare) ? undefined : scope.resolve(bare.text);
  if (name !== undefined) effects.calls.push(name);
}

// A function handed on as a value (a callback, an assignment, a return) is reached with its owner.
function recordFlow(node: ts.Identifier, scope: Scope, effects: () => Effects): void {
  if (DECLARATION_NAME(node) || !scope.declares(node.text) || !flowsToRun(node) || parameterShadows(node)) return;
  const name = scope.resolve(node.text);
  if (name !== undefined) effects().calls.push(name);
}

// A re-export loads its module; a renamed one, from a module or locally, keeps its original name.
function recordExport(path: string, node: ts.ExportDeclaration, facts: ModuleFacts): void {
  const [source] = relativeModule(path, node.moduleSpecifier);
  if (source !== undefined) { facts.reexports.push(source); effectsFor(facts.blocks, AT_LOAD).loads.push(source); }
  const clause = node.exportClause;
  if ((node.moduleSpecifier !== undefined && source === undefined) || clause === undefined || !ts.isNamedExports(clause)) return;
  for (const element of clause.elements) {
    if (element.propertyName !== undefined && !element.isTypeOnly) facts.renamed.set(element.name.text, [source ?? path, element.propertyName.text]);
  }
}

function moduleFacts(path: string, text: string | undefined): ModuleFacts {
  const facts: ModuleFacts = { blocks: new Map(), imports: new Map(), reexports: [], related: [], packages: new Set(), renamed: new Map() };
  if (text === undefined) return facts;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const { blocks } = facts;
  const scope = moduleScope(source);
  scope.dynamic.forEach(([specifier, exported], local) => { relativeModule(path, specifier).forEach(target => { facts.imports.set(local, [target, exported]); }); });
  const visit = (node: ts.Node, enclosing: string): void => {
    const owner = path === PREVIEW_ROOT ? AT_LOAD : functionName(node) ?? enclosing;
    // Every declared function is an owner, even one that calls nothing, so its name never falls through to a global match.
    if (owner !== enclosing) effectsFor(blocks, owner);
    if (ts.isImportDeclaration(node)) recordImport(path, node, facts);
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) recordExport(path, node, facts);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) recordCall(path, node, scope, effectsFor(blocks, owner));
    if (ts.isIdentifier(node)) recordFlow(node, scope, () => effectsFor(blocks, owner));
    ts.forEachChild(node, child => { visit(child, owner); });
  };
  visit(source, AT_LOAD);
  return facts;
}

// Activate owner `name` of a loaded module, or of the modules it re-exports when it declares none.
function reach(modules: ReadonlyMap<string, ModuleFacts>, reached: Set<string>, target: readonly [string, string], seen = new Set<string>()): void {
  const [path, name] = target;
  const facts = modules.get(path);
  if (facts === undefined || seen.has(path)) return;
  seen.add(path);
  const renamed = facts.renamed.get(name);
  if (facts.blocks.has(name)) reached.add(`${path}#${name}`);
  else if (renamed?.[0] === path) reached.add(`${path}#${renamed[1]}`);
  else if (renamed !== undefined) reach(modules, reached, renamed, seen);
  else facts.reexports.forEach(next => { reach(modules, reached, [next, name], seen); });
}

// The names an imported binding carries through renamed re-exports to its declaring module.
function exportNames(modules: ReadonlyMap<string, ModuleFacts>, target: readonly [string, string], seen = new Set<string>()): string[] {
  const [path, name] = target;
  const facts = modules.get(path);
  if (facts === undefined || seen.has(path) || facts.blocks.has(name)) return [name];
  seen.add(path);
  const renamed = facts.renamed.get(name);
  if (renamed === undefined) return [name, ...facts.reexports.flatMap(next => exportNames(modules, [next, name], seen))];
  return [name, ...(renamed[0] === path ? [renamed[1]] : exportNames(modules, renamed, seen))];
}

interface Walk { readonly modules: Map<string, ModuleFacts>; readonly reached: Set<string>; readonly globals: Set<string>; readonly violations: Set<string> }

// A bare call reaches the declaring or exporting module; a package import meets only the constructor check; an undeclared global matches everywhere.
// shortcut: a member call reaches only its own and imported modules, so an injected method from a module the caller does not import is not followed; upgrade to type-checker resolution if construction moves there.
function follow(walk: Walk, path: string, facts: ModuleFacts, call: string): void {
  const member = call.startsWith(MEMBER);
  const name = member ? call.slice(MEMBER.length) : call;
  const imported = member ? undefined : facts.imports.get(name);
  // The violation is the constructing call itself, under its own or an imported alias name; its body is not followed.
  const constructed = [name, ...(imported === undefined ? [] : exportNames(walk.modules, imported))].find(candidate => CONSTRUCTORS.has(candidate));
  if (constructed !== undefined) { walk.violations.add(`${path}: ${constructed}`); return; }
  if (imported !== undefined) reach(walk.modules, walk.reached, imported);
  else if (facts.blocks.has(name)) walk.reached.add(`${path}#${name}`);
  else if (!member && !facts.packages.has(name)) walk.globals.add(name);
  if (member) facts.related.forEach(next => { reach(walk.modules, walk.reached, [next, name]); });
}

// Follow calls from the root and loaded module initializers. An import alone never activates a function body.
export function previewStartupViolations(read: ReadSource): string[] {
  const walk: Walk = { modules: new Map(), reached: new Set(), globals: new Set(), violations: new Set() };
  const load = (path: string): void => {
    if (walk.modules.has(path)) return;
    walk.modules.set(path, moduleFacts(path, read(path))); walk.reached.add(`${path}#${AT_LOAD}`);
  };
  load(PREVIEW_ROOT);
  let previousCount = 0;
  while (previousCount !== walk.modules.size + walk.reached.size + walk.globals.size) {
    previousCount = walk.modules.size + walk.reached.size + walk.globals.size;
    for (const [path, facts] of [...walk.modules]) {
      facts.blocks.forEach((effects, owner) => {
        if (!walk.reached.has(`${path}#${owner}`) && !walk.globals.has(owner)) return;
        effects.loads.forEach(load);
        effects.calls.forEach(call => { follow(walk, path, facts, call); });
      });
    }
  }
  return [...walk.violations].sort();
}
