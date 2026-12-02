import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { z } from "zod";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const IMPORT_ROOTS = ["src", "scripts", "tests"];
const REEXPORT_ROOTS = ["src/", "scripts/"];
const MANIFEST_PATH = "tests/architecture/tooling/helpers/module-interfaces.json";
const DEVELOPMENT = "refs/remotes/origin/development";
const DESIGN_SYSTEM_BARREL = "src/dashboard/ds/ui.tsx";

const manifestSchema = z.strictObject({
  modules: z.array(z.strictObject({
    folder: z.string(),
    interfaces: z.array(z.string()).min(1),
    private: z.array(z.string()).min(1),
    frozenImports: z.array(z.strictObject({ importer: z.string(), target: z.string() })),
  })),
  frozenReexportFiles: z.array(z.string()),
});
type Manifest = z.infer<typeof manifestSchema>;
type Module = Manifest["modules"][number];
type Sources = ReadonlyMap<string, string>;

function parse(path: string, text: string): ts.SourceFile {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

function specifiers(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) found.push(node.arguments[0].text);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)) found.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function resolveImport(importer: string, specifier: string, sources: Sources): string | undefined {
  const raw = specifier.startsWith("@/") ? `src/dashboard/${specifier.slice(2)}`
    : specifier.startsWith(".") ? posix.join(posix.dirname(importer), specifier) : undefined;
  if (raw === undefined) return undefined;
  return [raw, raw.replace(/\.js$/u, ".ts"), raw.replace(/\.js$/u, ".tsx"), `${raw}/index.ts`, `${raw}/index.tsx`]
    .find(candidate => sources.has(candidate));
}

// A module's own files and its mirrored tests may use its private files.
function isInside(file: string, module: Module): boolean {
  return file.startsWith(`${module.folder}/`) || file.startsWith(`tests/${module.folder.replace(/^src\//u, "")}/`);
}

function isPrivate(file: string, module: Module): boolean {
  return !module.interfaces.includes(file) && module.private.some(glob => posix.matchesGlob(file, glob));
}

function isReexportOnly(source: ts.SourceFile): boolean {
  return source.statements.some(ts.isExportDeclaration) &&
    source.statements.every(node => ts.isExportDeclaration(node) || ts.isImportDeclaration(node));
}

function auditManifest(manifest: Manifest, sources: Sources): string[] {
  const violations: string[] = [];
  for (const module of manifest.modules) {
    for (const file of module.interfaces) {
      if (!sources.has(file) || !file.startsWith(`${module.folder}/`)) {
        violations.push(`${module.folder}: interface ${file} is not a source file in the module folder.`);
      } else if (module.private.some(glob => posix.matchesGlob(file, glob))) {
        violations.push(`${module.folder}: interface ${file} matches a private glob.`);
      }
    }
    for (const glob of module.private) {
      if (!glob.startsWith(`${module.folder}/`) || ![...sources.keys()].some(file => isPrivate(file, module) && posix.matchesGlob(file, glob))) {
        violations.push(`${module.folder}: private glob ${glob} matches no private file in the module folder.`);
      }
    }
  }
  return violations;
}

function auditPrivateImports(manifest: Manifest, sources: Sources): string[] {
  const violations = new Set<string>();
  const used = new Set<string>();
  for (const [importer, text] of sources) {
    for (const specifier of specifiers(parse(importer, text))) {
      const target = resolveImport(importer, specifier, sources);
      if (target === undefined) continue;
      for (const module of manifest.modules) {
        if (isInside(importer, module) || !isPrivate(target, module)) continue;
        const frozen = module.frozenImports.find(entry => entry.importer === importer && entry.target === target);
        if (frozen) used.add(JSON.stringify(frozen));
        else violations.add(`${importer}: imports private ${target}; import ${module.interfaces.join(" or ")} instead.`);
      }
    }
  }
  for (const module of manifest.modules) {
    for (const entry of module.frozenImports) {
      if (!used.has(JSON.stringify(entry))) {
        violations.add(`${module.folder}: frozen import ${entry.importer} -> ${entry.target} no longer exists. Remove the entry.`);
      }
    }
  }
  return [...violations];
}

function auditReexports(manifest: Manifest, sources: Sources): string[] {
  const allowed = new Set([DESIGN_SYSTEM_BARREL, ...manifest.modules.flatMap(module => module.interfaces)]);
  const frozen = new Set(manifest.frozenReexportFiles);
  const violations: string[] = [];
  for (const [file, text] of sources) {
    if (!REEXPORT_ROOTS.some(root => file.startsWith(root)) || allowed.has(file)) continue;
    const reexportOnly = isReexportOnly(parse(file, text));
    if (reexportOnly && !frozen.has(file)) {
      violations.push(`${file}: only re-exports. Import the owning file directly, or list it as a module interface in ${MANIFEST_PATH}.`);
    } else if (!reexportOnly && frozen.has(file)) {
      violations.push(`${file}: frozen re-export-only file no longer only re-exports. Remove the entry.`);
    }
  }
  for (const file of frozen) {
    if (!sources.has(file)) violations.push(`${file}: frozen re-export-only file no longer exists. Remove the entry.`);
  }
  return violations;
}

function auditShrink(head: Manifest, base: Manifest): string[] {
  const violations: string[] = [];
  for (const file of head.frozenReexportFiles) {
    if (!base.frozenReexportFiles.includes(file)) {
      violations.push(`${file}: re-export-only exception is not on development; the list can only shrink.`);
    }
  }
  for (const module of head.modules) {
    const previous = base.modules.find(entry => entry.folder === module.folder);
    if (previous === undefined) continue;
    for (const entry of module.frozenImports) {
      const wasFrozen = previous.frozenImports.some(old => old.importer === entry.importer && old.target === entry.target);
      if (isPrivate(entry.target, previous) && !wasFrozen) {
        violations.push(`${entry.importer} -> ${entry.target}: frozen import is not on development; the list can only shrink.`);
      }
    }
  }
  return violations;
}

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function developmentManifest(): Manifest | undefined {
  const commit = git(["rev-parse", "--verify", `${DEVELOPMENT}^{commit}`]).trim();
  if (git(["ls-tree", "--name-only", commit, "--", MANIFEST_PATH]) === "") return undefined;
  return manifestSchema.parse(JSON.parse(git(["show", `${commit}:${MANIFEST_PATH}`])));
}

const fixtureText = (name: string) =>
  readFileSync(new URL(`./fixtures/module-interface-lock/${name}.ts.txt`, import.meta.url), "utf8");

const KIT: Module = {
  folder: "src/kit",
  interfaces: ["src/kit/kit.ts"],
  private: ["src/kit/helper*.ts"],
  frozenImports: [],
};

function fixture(files: Record<string, string> = {}, module: Module = KIT, frozenReexportFiles: string[] = []) {
  const sources = new Map([
    ["src/kit/kit.ts", fixtureText("kit/kit")],
    ["src/kit/helper.ts", fixtureText("kit/helper")],
    ...Object.entries(files),
  ]);
  const manifest: Manifest = { modules: [module], frozenReexportFiles };
  return [...auditManifest(manifest, sources), ...auditPrivateImports(manifest, sources), ...auditReexports(manifest, sources)];
}

describe("module interface lock", () => {
  it("keeps the checkout behind its listed module interfaces and shrinks frozen entries against development", () => {
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(MANIFEST_PATH, "utf8")));
    const files = gitVisibleFiles(IMPORT_ROOTS).filter(path => /\.tsx?$/u.test(path));
    const sources = new Map(files.map(path => [path, readFileSync(path, "utf8")]));
    assert.ok(manifest.modules.length > 0 && sources.size > 0, "the guard must scan listed modules and source files");
    const target = git(["config", "--local", "--default", "development", "--get", "relay.sizeCeilingsBase"]).trim();
    const base = target === "development" ? developmentManifest() : undefined;
    const violations = [
      ...auditManifest(manifest, sources),
      ...auditPrivateImports(manifest, sources),
      ...auditReexports(manifest, sources),
      ...(base ? auditShrink(manifest, base) : []),
    ];
    assert.deepEqual(violations, [], violations.join("\n"));
  });

  it("rejects an outside import of a private file and admits the interface", () => {
    assert.deepEqual(fixture({ "src/outside.ts": fixtureText("outside-private") }), [
      "src/outside.ts: imports private src/kit/helper.ts; import src/kit/kit.ts instead.",
    ]);
    assert.deepEqual(fixture({ "src/outside.ts": fixtureText("outside-interface") }), []);
  });

  it.each([
    "export type { Helper } from \"./kit/helper.js\";\nexport const local = 1;",
    "export const load = () => import(\"./kit/helper.js\");",
    "export type Loaded = typeof import(\"./kit/helper.ts\");",
    "export * from \"./kit/helper.js\";\nexport const local = 1;",
  ])("rejects the private import form %s", (text) => {
    assert.deepEqual(fixture({ "src/outside.ts": text }), [
      "src/outside.ts: imports private src/kit/helper.ts; import src/kit/kit.ts instead.",
    ]);
  });

  it("lets the module's own files and mirrored tests use its private files", () => {
    const sibling = fixtureText("outside-private").replace("./kit/helper.js", "./helper.js");
    const mirrored = fixtureText("outside-private").replace("./kit/helper.js", "../../src/kit/helper.js");
    assert.deepEqual(fixture({ "src/kit/other.ts": sibling, "tests/kit/helper.test.ts": mirrored }), []);
    assert.deepEqual(fixture({ "tests/other/helper.test.ts": mirrored }), [
      "tests/other/helper.test.ts: imports private src/kit/helper.ts; import src/kit/kit.ts instead.",
    ]);
  });

  it("admits an exactly frozen outside import and rejects a stale one", () => {
    const frozen = { ...KIT, frozenImports: [{ importer: "src/outside.ts", target: "src/kit/helper.ts" }] };
    assert.deepEqual(fixture({ "src/outside.ts": fixtureText("outside-private") }, frozen), []);
    assert.deepEqual(fixture({ "src/outside.ts": fixtureText("outside-interface") }, frozen), [
      "src/kit: frozen import src/outside.ts -> src/kit/helper.ts no longer exists. Remove the entry.",
    ]);
  });

  it("rejects a new re-export-only file unless it is a listed interface or the design-system barrel", () => {
    assert.deepEqual(fixture({ "src/barrel.ts": fixtureText("reexport-only") }), [
      `src/barrel.ts: only re-exports. Import the owning file directly, or list it as a module interface in ${MANIFEST_PATH}.`,
    ]);
    const designSystem = `import "./ds.css";\n${fixtureText("reexport-only")}`;
    assert.deepEqual(fixture({ [DESIGN_SYSTEM_BARREL]: designSystem }), []);
    assert.deepEqual(fixture({ "src/mixed.ts": `${fixtureText("reexport-only")}export const local = 1;\n` }), []);
  });

  it("admits a frozen re-export-only file and rejects a stale entry", () => {
    assert.deepEqual(fixture({ "src/barrel.ts": fixtureText("reexport-only") }, KIT, ["src/barrel.ts"]), []);
    assert.deepEqual(fixture({ "src/barrel.ts": "export const local = 1;\n" }, KIT, ["src/barrel.ts", "src/gone.ts"]), [
      "src/barrel.ts: frozen re-export-only file no longer only re-exports. Remove the entry.",
      "src/gone.ts: frozen re-export-only file no longer exists. Remove the entry.",
    ]);
  });

  it("rejects an interface listed as private, a glob outside the folder and a glob that matches nothing", () => {
    const broken = { ...KIT, private: ["src/kit/*.ts", "src/other/*.ts", "src/kit/missing-*.ts"] };
    assert.deepEqual(fixture({}, broken), [
      "src/kit: interface src/kit/kit.ts matches a private glob.",
      "src/kit: private glob src/other/*.ts matches no private file in the module folder.",
      "src/kit: private glob src/kit/missing-*.ts matches no private file in the module folder.",
    ]);
  });

  it("lets frozen lists only shrink against development", () => {
    const base: Manifest = { modules: [KIT], frozenReexportFiles: ["src/old.ts"] };
    const added = { importer: "src/outside.ts", target: "src/kit/helper.ts" };
    assert.deepEqual(auditShrink({ modules: [KIT], frozenReexportFiles: [] }, base), []);
    assert.deepEqual(auditShrink({ modules: [{ ...KIT, frozenImports: [added] }], frozenReexportFiles: ["src/old.ts", "src/new.ts"] }, base), [
      "src/new.ts: re-export-only exception is not on development; the list can only shrink.",
      "src/outside.ts -> src/kit/helper.ts: frozen import is not on development; the list can only shrink.",
    ]);
    const newlyPrivate = { importer: "src/outside.ts", target: "src/kit/extra.ts" };
    const listedNow = { ...KIT, private: [...KIT.private, "src/kit/extra.ts"], frozenImports: [newlyPrivate] };
    const newModule = { ...KIT, folder: "src/new", frozenImports: [added] };
    assert.deepEqual(auditShrink({ modules: [listedNow, newModule], frozenReexportFiles: [] }, base), []);
  });
});
