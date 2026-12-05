import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const PREVIEW_ROOT = "src/backend/app/bootstrap/preview-dashboard.ts";
// Calls that construct a credential store, a browser or a worker. Importing their modules is allowed.
const CONSTRUCTORS = new Set([
  "createCredentialStore", "createCanonicalCredentials", "createChatGptCredentialRepository", "createDuoCredentialStore",
  "launchPersistentContext", "createCommandBrowserManager", "composeWorkerPool", "realWorkerProcessSpawner", "composeOwnedWorkerRuntime",
]);
const LAUNCH_READERS: Readonly<Record<string, readonly string[]>> = {
  previewRuntimeFromEnvironment: ["src/backend/app/bootstrap/preview-dashboard.ts", "src/backend/app/config/runtime-isolation.ts"],
  readPreviewRuntime: ["src/backend/app/config/runtime-isolation.ts", "src/models/config/secrets.ts"],
};

type ReadSource = (path: string) => string | undefined;

function repositorySource(path: string): string | undefined {
  return existsSync(join(REPO_ROOT, path)) ? readFileSync(join(REPO_ROOT, path), "utf8") : undefined;
}

function relativeModule(from: string, specifier: ts.Expression | undefined): string[] {
  if (specifier === undefined || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(".")) return [];
  return [relative(REPO_ROOT, resolve(REPO_ROOT, dirname(from), specifier.text.replace(/\.js$/u, ".ts"))).replaceAll("\\", "/")];
}

function calledName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
}

// What one module does when it loads: the modules it loads in turn, and the constructors it calls.
function startupEffects(path: string, text: string, wholeModule: boolean) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const loads: string[] = [], constructs: string[] = [];
  const visit = (node: ts.Node, atLoad: boolean): void => {
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly !== true) loads.push(...relativeModule(path, node.moduleSpecifier));
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) loads.push(...relativeModule(path, node.moduleSpecifier));
    if (ts.isCallExpression(node) && atLoad) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) loads.push(...relativeModule(path, node.arguments[0]));
      const name = calledName(node);
      if (name !== undefined && CONSTRUCTORS.has(name)) constructs.push(name);
    }
    ts.forEachChild(node, child => { visit(child, atLoad && (wholeModule || !ts.isFunctionLike(child))); });
  };
  visit(source, true);
  return { loads, constructs };
}

/**
 * Constructors a preview backend reaches at startup. Every line of the root counts, because its functions are the preview.
 * In the modules it loads, only code that runs at load counts: a module may define a constructor call without making it.
 */
function previewStartupViolations(read: ReadSource): string[] {
  const seen = new Set<string>(), pending = [PREVIEW_ROOT], violations: string[] = [];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const text = seen.has(path) ? undefined : read(path);
    if (text === undefined) continue;
    seen.add(path);
    const { loads, constructs } = startupEffects(path, text, path === PREVIEW_ROOT);
    pending.push(...loads);
    violations.push(...constructs.map(name => `${path}: ${name}`));
  }
  return violations.sort();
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
