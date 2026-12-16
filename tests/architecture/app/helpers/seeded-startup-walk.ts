import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../../support/helpers/guard-files.js";
import { calledName, MEMBER, moduleScope } from "./seeded-startup-scope.js";

export const SEEDED_ROOT = "src/backend/app/bootstrap/seeded-dashboard.ts";
export const NODE_WORKER = "node:worker_threads Worker";
const CONSTRUCTORS = new Set([
  "createCredentialStore", "createCanonicalCredentials", "createChatGptCredentialRepository", "createDuoCredentialStore",
  "launchPersistentContext", "createCommandBrowserManager", "createWorkerPool", "composeWorkerPool", "realWorkerProcessSpawner",
  "composeOwnedWorkerRuntime", NODE_WORKER,
]);

export type ReadSource = (path: string) => string | undefined;
interface Effects { readonly loads: string[]; readonly calls: string[] }
interface PropertyOwner { readonly name: string; readonly builders: string[]; readonly anonymous: boolean }
interface ModuleFacts { readonly blocks: Map<string, Effects>; readonly imports: Map<string, readonly [string, string]>;
  readonly reexports: string[]; readonly related: string[]; readonly packages: Set<string>; readonly renamed: Map<string, readonly [string, string]>;
  readonly properties: Map<string, PropertyOwner> }
const AT_LOAD = "";

export function repositorySource(path: string): string | undefined {
  return existsSync(join(REPO_ROOT, path)) ? readFileSync(join(REPO_ROOT, path), "utf8") : undefined;
}

function relativeModule(from: string, specifier: ts.Expression | undefined): string[] {
  if (specifier === undefined || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(".")) return [];
  return [relative(REPO_ROOT, resolve(REPO_ROOT, dirname(from), specifier.text.replace(/\.js$/u, ".ts"))).replaceAll("\\", "/")];
}

function functionName(node: ts.Node): string | undefined {
  if (!ts.isFunctionLike(node)) return undefined;
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isConstructorDeclaration(node) && ts.isClassLike(parent)) return parent.name?.text;
  return node.name !== undefined && (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name)) ? node.name.text : undefined;
}

function propertyName(node: ts.Node): string | undefined {
  const parent = node.parent;
  if (!ts.isFunctionLike(node) || parent === undefined || !ts.isPropertyAssignment(parent) || parent.initializer !== node) return undefined;
  return ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name) ? parent.name.text : undefined;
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

function flowsToRun(node: ts.Node): boolean {
  let current = node;
  while (VALUE_WRAPPERS.some(test => test(current.parent))) current = current.parent;
  const parent = current.parent;
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression !== current) return true;
  if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === current)) return true;
  if (ts.isVariableDeclaration(parent) && parent.initializer === current && ts.findAncestor(parent, ts.isFunctionLike) !== undefined) return true;
  return ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === current;
}

function bindsName(name: ts.BindingName, text: string): boolean {
  return ts.isIdentifier(name) ? name.text === text : name.elements.some(element => !ts.isOmittedExpression(element) && bindsName(element.name, text));
}

function parameterShadows(node: ts.Identifier): boolean {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (ts.isFunctionLike(current) && current.parameters.some(parameter => bindsName(parameter.name, node.text))) return true;
  }
  return false;
}

type Scope = ReturnType<typeof moduleScope>;

function recordCall(path: string, node: ts.CallExpression | ts.NewExpression, scope: Scope, effects: Effects): void {
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) effects.loads.push(...relativeModule(path, node.arguments?.[0]));
  const bare = ts.isIdentifier(node.expression) ? node.expression : undefined;
  const name = bare === undefined ? calledName(node.expression) : parameterShadows(bare) ? undefined : scope.resolve(bare.text);
  if (name !== undefined) effects.calls.push(name);
}

function recordFlow(node: ts.Identifier, scope: Scope, effects: () => Effects): void {
  if (DECLARATION_NAME(node) || !scope.declares(node.text) || !flowsToRun(node) || parameterShadows(node)) return;
  const name = scope.resolve(node.text);
  if (name !== undefined) effects().calls.push(name);
}

function recordExport(path: string, node: ts.ExportDeclaration, facts: ModuleFacts): void {
  const [source] = relativeModule(path, node.moduleSpecifier);
  if (source !== undefined) {
    facts.reexports.push(source);
    effectsFor(facts.blocks, AT_LOAD).loads.push(source);
  }
  const clause = node.exportClause;
  if ((node.moduleSpecifier !== undefined && source === undefined) || clause === undefined || !ts.isNamedExports(clause)) return;
  for (const element of clause.elements) {
    if (element.propertyName !== undefined && !element.isTypeOnly) facts.renamed.set(element.name.text, [source ?? path, element.propertyName.text]);
  }
}

function ownerFor(path: string, node: ts.Node, enclosing: string, properties: ModuleFacts["properties"]): string {
  if (path === SEEDED_ROOT) return AT_LOAD;
  const name = functionName(node);
  const property = propertyName(node);
  if (property === undefined) return name ?? enclosing;
  const anonymous = name === undefined;
  const owner = anonymous ? `${MEMBER}${property}@${node.pos}` : property;
  const builders = [...properties.get(owner)?.builders ?? [], enclosing];
  properties.set(owner, { name: property, builders, anonymous });
  return owner;
}

function moduleFacts(path: string, text: string | undefined): ModuleFacts {
  const facts: ModuleFacts = { blocks: new Map(), imports: new Map(), reexports: [], related: [], packages: new Set(), renamed: new Map(), properties: new Map() };
  if (text === undefined) return facts;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const { blocks } = facts;
  const scope = moduleScope(source);
  scope.dynamic.forEach(([specifier, exported], local) => { relativeModule(path, specifier).forEach(target => { facts.imports.set(local, [target, exported]); }); });
  const visit = (node: ts.Node, enclosing: string): void => {
    const owner = ownerFor(path, node, enclosing, facts.properties);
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

function exportNames(modules: ReadonlyMap<string, ModuleFacts>, target: readonly [string, string], seen = new Set<string>()): string[] {
  const [path, name] = target;
  const facts = modules.get(path);
  if (facts === undefined || seen.has(path) || facts.blocks.has(name)) return [name];
  seen.add(path);
  const renamed = facts.renamed.get(name);
  if (renamed === undefined) return [name, ...facts.reexports.flatMap(next => exportNames(modules, [next, name], seen))];
  return [name, ...(renamed[0] === path ? [renamed[1]] : exportNames(modules, renamed, seen))];
}

interface Walk { readonly modules: Map<string, ModuleFacts>; readonly reached: Set<string>; readonly globals: Set<string>; readonly members: Set<string>;
  readonly violations: Set<string> }

function follow(walk: Walk, path: string, facts: ModuleFacts, call: string): void {
  const member = call.startsWith(MEMBER);
  const name = member ? call.slice(MEMBER.length) : call;
  const imported = member ? undefined : facts.imports.get(name);
  const constructed = [name, ...(imported === undefined ? [] : exportNames(walk.modules, imported))].find(candidate => CONSTRUCTORS.has(candidate));
  if (constructed !== undefined) {
    walk.violations.add(`${path}: ${constructed}`);
    return;
  }
  if (member) {
    walk.members.add(name);
    walk.members.add(`${name}#${path}`);
  }
  if (imported !== undefined) reach(walk.modules, walk.reached, imported);
  else if (facts.blocks.has(name)) walk.reached.add(`${path}#${name}`);
  else if (!member && !facts.packages.has(name)) walk.globals.add(name);
  if (member) facts.related.forEach(next => { reach(walk.modules, walk.reached, [next, name]); });
}

function active(walk: Walk, path: string, facts: ModuleFacts, owner: string): boolean {
  const key = `${path}#${owner}`;
  if (walk.reached.has(key) || walk.globals.has(owner)) return true;
  const property = facts.properties.get(owner);
  if (!property?.builders.some(builder => walk.reached.has(`${path}#${builder}`) || walk.globals.has(builder))) return false;
  const called = property.anonymous ? walk.members.has(property.name)
    : facts.related.some(caller => walk.members.has(`${property.name}#${caller}`));
  if (!called) return false;
  walk.reached.add(key);
  return true;
}

export function seededStartupViolations(read: ReadSource): string[] {
  const walk: Walk = { modules: new Map(), reached: new Set(), globals: new Set(), members: new Set(), violations: new Set() };
  const load = (path: string): void => {
    if (walk.modules.has(path)) return;
    walk.modules.set(path, moduleFacts(path, read(path)));
    walk.reached.add(`${path}#${AT_LOAD}`);
  };
  load(SEEDED_ROOT);
  let previousCount = 0;
  const progress = (): number => walk.modules.size + walk.reached.size + walk.globals.size + walk.members.size;
  while (previousCount !== progress()) {
    previousCount = progress();
    for (const [path, facts] of [...walk.modules]) {
      facts.blocks.forEach((effects, owner) => {
        if (!active(walk, path, facts, owner)) return;
        effects.loads.forEach(load);
        effects.calls.forEach(call => { follow(walk, path, facts, call); });
      });
    }
  }
  return [...walk.violations].sort();
}
