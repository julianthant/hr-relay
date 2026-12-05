import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const PREVIEW_ROOT = "src/backend/app/bootstrap/preview-dashboard.ts";
// Owners a preview must not load: credentials, browsers, workers, profiles, stores and the installed composition.
const FORBIDDEN = [
  ...["credential-store", "canonical-credential-store", "chatgpt-credential-repository", "duo-credential-store", "verifier-store"]
    .map(owner => `src/backend/storage/configuration/${owner}.ts`),
  "src/backend/storage/sqlite/", "src/backend/storage/maintenance/",
  "src/backend/storage/admission/admission", "src/backend/storage/admission/installation",
  "src/backend/runtime/", "src/backend/profiles/", "src/backend/accounts/", "src/backend/app/composition/",
];
const LAUNCH_READERS: Readonly<Record<string, readonly string[]>> = {
  previewRuntimeFromEnvironment: ["src/backend/app/bootstrap/preview-dashboard.ts", "src/backend/app/config/runtime-isolation.ts"],
  readPreviewRuntime: ["src/backend/app/config/runtime-isolation.ts", "src/models/config/secrets.ts"],
};

function staticImports(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(join(REPO_ROOT, path), "utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  return source.statements.flatMap(statement => {
    const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly === true
      : ts.isExportDeclaration(statement) ? statement.isTypeOnly : true;
    if (typeOnly || !(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))) return [];
    const specifier = statement.moduleSpecifier;
    if (specifier === undefined || !ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) return [];
    return [relative(REPO_ROOT, resolve(REPO_ROOT, dirname(path), specifier.text.replace(/\.js$/u, ".ts"))).replaceAll("\\", "/")];
  });
}

// Every repository module the entry loads when its process starts.
function startupClosure(entry: string): string[] {
  const seen = new Set<string>(), pending = [entry];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    if (seen.has(path) || !existsSync(join(REPO_ROOT, path))) continue;
    seen.add(path);
    pending.push(...staticImports(path));
  }
  return [...seen].sort();
}

describe("preview root isolation", () => {
  it("loads no credential, browser, worker, profile, store or installed-composition module at startup", () => {
    const closure = startupClosure(PREVIEW_ROOT);
    assert.ok(closure.includes("src/backend/storage/admission/lifetime-lock.ts"), "the closure walk follows relative imports");
    assert.deepEqual(closure.filter(path => FORBIDDEN.some(prefix => path.startsWith(prefix))), []);
  });

  it("keeps the preview launch readers out of every other source module", () => {
    const sources = gitVisibleFiles(["src"]).filter(path => /\.tsx?$/u.test(path));
    for (const [reader, owners] of Object.entries(LAUNCH_READERS)) {
      const users = sources.filter(path => readFileSync(join(REPO_ROOT, path), "utf8").includes(reader));
      assert.deepEqual(users.sort(), owners, `${reader} is read only by the preview's own modules`);
    }
  });
});
