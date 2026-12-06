import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const PREVIEW_ROOT = "src/backend/app/bootstrap/preview-dashboard.ts";
// The Node thread constructor, recognized by its module so another class named Worker is not one.
const NODE_WORKER = "node:worker_threads Worker";
// Calls that construct a credential store, a browser or a worker. Importing their modules is allowed.
const CONSTRUCTORS = new Set([
  "createCredentialStore", "createCanonicalCredentials", "createChatGptCredentialRepository", "createDuoCredentialStore",
  "launchPersistentContext", "createCommandBrowserManager", "createWorkerPool", "composeWorkerPool", "realWorkerProcessSpawner",
  "composeOwnedWorkerRuntime", NODE_WORKER,
]);
const LAUNCH_READERS: Readonly<Record<string, readonly string[]>> = {
  previewRuntimeFromEnvironment: ["src/backend/app/bootstrap/preview-dashboard.ts", "src/backend/app/config/launch-workspace.ts"],
  readPreviewRuntime: ["src/backend/app/config/launch-workspace.ts", "src/models/config/secrets.ts"],
};

type ReadSource = (path: string) => string | undefined;
interface Effects { readonly loads: string[]; readonly calls: string[] }
const AT_LOAD = "";

function repositorySource(path: string): string | undefined {
  return existsSync(join(REPO_ROOT, path)) ? readFileSync(join(REPO_ROOT, path), "utf8") : undefined;
}

function relativeModule(from: string, specifier: ts.Expression | undefined): string[] {
  if (specifier === undefined || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(".")) return [];
  return [relative(REPO_ROOT, resolve(REPO_ROOT, dirname(from), specifier.text.replace(/\.js$/u, ".ts"))).replaceAll("\\", "/")];
}

function calledName(callee: ts.Expression): string | undefined {
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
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

function recordImport(path: string, node: ts.ImportDeclaration, blocks: Map<string, Effects>): void {
  if (node.importClause?.isTypeOnly === true) return;
  effectsFor(blocks, AT_LOAD).loads.push(...relativeModule(path, node.moduleSpecifier));
  const threads = ts.isStringLiteralLike(node.moduleSpecifier) && /^(?:node:)?worker_threads$/u.test(node.moduleSpecifier.text);
  const bindings = node.importClause?.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings)) {
    if (threads) effectsFor(blocks, "Worker").calls.push(NODE_WORKER);
    return;
  }
  for (const binding of bindings.elements) {
    if (binding.isTypeOnly) continue;
    const imported = (binding.propertyName ?? binding.name).text;
    if (threads && imported === "Worker") effectsFor(blocks, binding.name.text).calls.push(NODE_WORKER);
    else if (binding.propertyName !== undefined) effectsFor(blocks, binding.name.text).calls.push(imported);
  }
}

function startupEffects(path: string, text: string): Map<string, Effects> {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const blocks = new Map<string, Effects>();
  const visit = (node: ts.Node, enclosing: string): void => {
    const owner = path === PREVIEW_ROOT ? AT_LOAD : functionName(node) ?? enclosing;
    if (ts.isImportDeclaration(node)) recordImport(path, node, blocks);
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      effectsFor(blocks, AT_LOAD).loads.push(...relativeModule(path, node.moduleSpecifier));
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const effects = effectsFor(blocks, owner);
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) effects.loads.push(...relativeModule(path, node.arguments?.[0]));
      const name = calledName(node.expression);
      if (name !== undefined) effects.calls.push(name);
    }
    ts.forEachChild(node, child => { visit(child, owner); });
  };
  visit(source, AT_LOAD);
  return blocks;
}

// Follow named calls from the root and loaded module initializers. An import alone never activates a function body.
function previewStartupViolations(read: ReadSource): string[] {
  const modules = new Map<string, Map<string, Effects>>();
  const reached = new Set([AT_LOAD]);
  const violations = new Set<string>();
  const load = (path: string): void => {
    if (modules.has(path)) return;
    const text = read(path);
    modules.set(path, text === undefined ? new Map<string, Effects>() : startupEffects(path, text));
  };
  load(PREVIEW_ROOT);
  let previousCount = 0;
  while (previousCount !== modules.size + reached.size) {
    previousCount = modules.size + reached.size;
    for (const [path, blocks] of modules) {
      blocks.forEach((effects, owner) => {
        if (!reached.has(owner)) return;
        effects.loads.forEach(load);
        for (const name of effects.calls) {
          reached.add(name);
          if (CONSTRUCTORS.has(name)) violations.add(`${path}: ${name}`);
        }
      });
    }
  }
  return [...violations].sort();
}

function planted(rootSuffix: string, modules: Readonly<Record<string, string>> = {}): ReadSource {
  return path => path === PREVIEW_ROOT ? `${repositorySource(path) ?? ""}\n${rootSuffix}` : modules[path] ?? repositorySource(path);
}

describe("preview root isolation", () => {
  it("constructs no credential store, browser or worker when the preview backend starts", () => {
    assert.deepEqual(previewStartupViolations(repositorySource), []);
  });

  it("rejects a constructor in the root and one reached through a startup dynamic import", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(previewStartupViolations(planted(
      'function later() { return createCredentialStore({}); }\nawait import("./planted-owner.js");',
      { [owner]: 'export const browser = await chromium.launchPersistentContext("profile");' },
    )), [`${owner}: launchPersistentContext`, `${PREVIEW_ROOT}: createCredentialStore`]);
  });

  it("rejects construction reached through a helper the root invokes", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(previewStartupViolations(planted(
      'import { boot as start } from "./planted-owner.js";\nstart();',
      { [owner]: "export function boot() { return open(); }\nconst open = () => createCredentialStore({});" },
    )), [`${owner}: createCredentialStore`]);
  });

  it("rejects the production worker-pool factory reached from a module initializer", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(previewStartupViolations(planted(
      'import "./planted-owner.js";',
      { [owner]: "function startWorkers() { return createWorkerPool({}); }\nexport const workers = startWorkers();" },
    )), [`${owner}: createWorkerPool`]);
  });

  it("rejects a Node worker constructed in a #private method reached from startup", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(previewStartupViolations(planted('import { Owner } from "./planted-owner.js";\nnew Owner().run();', {
      [owner]: 'import { Worker } from "node:worker_threads";\nexport class Owner {\n  #spawn() { return new Worker("./job.js"); }\n  run() { return this.#spawn(); }\n}',
    })), [`${owner}: ${NODE_WORKER}`]);
  });

  it("allows a #private method that constructs a browser when startup never reaches it", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(previewStartupViolations(planted('import "./planted-owner.js";', {
      [owner]: 'export class Owner {\n  async #open() { return await chromium.launchPersistentContext("profile"); }\n}',
    })), []);
  });

  it.each([
    { title: "an imported alias", suffix: 'import { Worker as Thread } from "node:worker_threads";\nnew Thread("./job.js");' },
    { title: "its own name", suffix: 'import { Worker } from "node:worker_threads";\nfunction run() { return new Worker("./job.js"); }' },
    { title: "the module namespace", suffix: 'import * as threads from "worker_threads";\nnew threads.Worker("./job.js");' },
  ])("rejects a Node worker constructed in the root under $title", ({ suffix }) => {
    assert.deepEqual(previewStartupViolations(planted(suffix)), [`${PREVIEW_ROOT}: ${NODE_WORKER}`]);
  });

  it("allows importing the Node worker constructor without constructing one", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(previewStartupViolations(planted(
      'import { Worker as Thread } from "node:worker_threads";\nimport { plantedThread } from "./planted-owner.js";\nexport const kept = [Thread, plantedThread];',
      { [owner]: 'import { Worker } from "node:worker_threads";\nexport function plantedThread() { return new Worker("./job.js"); }' },
    )), []);
  });

  it("allows importing a module that only defines a constructor call", () => {
    const owner = "src/backend/app/bootstrap/planted-owner.ts";
    assert.deepEqual(previewStartupViolations(planted(
      'import { open } from "./planted-owner.js";\nexport const reader = open;',
      { [owner]: "export function open() { return createCredentialStore({}); }" },
    )), []);
  });

  it("keeps the preview launch readers out of every other source module", () => {
    const sources = gitVisibleFiles(["src"]).filter(path => /\.tsx?$/u.test(path));
    for (const [reader, owners] of Object.entries(LAUNCH_READERS)) {
      const users = sources.filter(path => repositorySource(path)?.includes(reader) === true);
      assert.deepEqual(users.sort(), owners, `${reader} is read only by the preview's own modules`);
    }
  });
});
