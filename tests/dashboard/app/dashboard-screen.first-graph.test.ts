import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");

function staticImports(file: string): readonly string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  return source.statements.flatMap(statement => {
    const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword : ts.isExportDeclaration(statement) && statement.isTypeOnly;
    if (typeOnly || !ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
    const target = statement.moduleSpecifier;
    return target !== undefined && ts.isStringLiteral(target) && target.text.startsWith(".") ? [resolve(dirname(file), target.text)] : [];
  });
}

const sourceOf = (path: string) => [path.replace(/\.js$/u, ".ts"), path.replace(/\.js$/u, ".tsx"), path].find(existsSync);

function firstGraph(entry: string): ReadonlySet<string> {
  const seen = new Set<string>(), pending = [resolve(ROOT, entry)];
  for (const file of pending) {
    const path = relative(ROOT, file);
    if (seen.has(path)) continue;
    seen.add(path);
    if (!/\.tsx?$/u.test(file)) continue;
    for (const target of staticImports(file)) {
      const found = sourceOf(target);
      if (found === undefined) throw new Error(`${path} imports ${target}, which does not exist`);
      pending.push(found);
    }
  }
  return seen;
}

it("starts with only the storage notice and theme switch of the Settings pages", () => {
  const settings = [...firstGraph("src/dashboard/app/boot.tsx")].filter(path => path.startsWith("src/dashboard/surfaces/settings/") && path.endsWith(".tsx"));
  expect(settings.sort()).toEqual([
    "src/dashboard/surfaces/settings/general/appearance-settings.tsx",
    "src/dashboard/surfaces/settings/storage/storage-settings.tsx",
  ]);
});

it("starts without the code and styles of the sign-in and Duo setup screens", () => {
  const graph = firstGraph("src/dashboard/app/boot.tsx");
  expect([...graph]).toEqual(expect.arrayContaining(["src/dashboard/app/dashboard-screen.tsx", "src/dashboard/app/loaded-app.tsx"]));
  const setup = ["onboarding.tsx", "onboarding.css", "onboarding-setup.tsx", "onboarding-setup.css", "onboarding-steps.tsx", "onboarding-setup-model.ts", "onboarding-page-model.ts"];
  expect(setup.map(name => `src/dashboard/surfaces/shell/${name}`).filter(path => graph.has(path))).toEqual([]);
});
