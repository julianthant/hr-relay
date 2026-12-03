import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { z } from "zod";
import { developmentRatchetBase, DEVELOPMENT_REF, gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const IMPORT_ROOTS = ["src", "scripts", "tests"];
const REEXPORT_ROOTS = ["src/", "scripts/"];
const MANIFEST_PATH = "tests/architecture/tooling/helpers/module-interfaces.json";
const DESIGN_SYSTEM_BARREL = "src/dashboard/ds/ui.tsx";

const manifestSchema = z.strictObject({
  modules: z.array(z.strictObject({
    folder: z.string(),
    interfaces: z.array(z.string()).min(1),
    private: z.array(z.string()).min(1),
    privateImporters: z.array(z.string()).min(1).optional(),
    frozenImports: z.array(z.strictObject({ importer: z.string(), target: z.string() })),
  })),
  frozenReexportFiles: z.array(z.string()),
});
type Manifest = z.infer<typeof manifestSchema>;
type Module = Manifest["modules"][number];
type Sources = ReadonlyMap<string, string>;

function parse(path: string, text: string): ts.SourceFile {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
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

function resolveImport(importer: string, specifier: string, sources: { has(path: string): boolean }): string | undefined {
  const raw = specifier.startsWith("@/") ? `src/dashboard/${specifier.slice(2)}`
    : specifier.startsWith(".") ? posix.join(posix.dirname(importer), specifier) : undefined;
  if (raw === undefined) return undefined;
  return [raw, raw.replace(/\.js$/u, ".ts"), raw.replace(/\.js$/u, ".tsx"), `${raw}/index.ts`, `${raw}/index.tsx`]
    .find(candidate => sources.has(candidate));
}

function isPrivate(file: string, module: Module): boolean {
  return !module.interfaces.includes(file) && module.private.some(glob => posix.matchesGlob(file, glob));
}

// A side-effect import (`import "x";`) runs code, so its file is more than a re-export layer.
function isReexportOnly(source: ts.SourceFile): boolean {
  return source.statements.some(ts.isExportDeclaration) && source.statements.every(node =>
    ts.isExportDeclaration(node) || (ts.isImportDeclaration(node) && node.importClause !== undefined));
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
      if (!glob.startsWith(`${module.folder}/`) ||
        ![...sources.keys()].some(file => !module.interfaces.includes(file) && posix.matchesGlob(file, glob))) {
        violations.push(`${module.folder}: private glob ${glob} matches no private file in the module folder.`);
      }
    }
  }
  return violations;
}

function privateModulesByFile(manifest: Manifest, sources: Sources): Map<string, Module[]> {
  const owners = new Map<string, Module[]>();
  for (const module of manifest.modules) {
    for (const file of sources.keys()) {
      if (!isPrivate(file, module)) continue;
      const modules = owners.get(file);
      if (modules) modules.push(module);
      else owners.set(file, [module]);
    }
  }
  return owners;
}

function importKey(importer: string, target: string): string {
  return `${importer}\0${target}`;
}

function auditSources(manifest: Manifest, sources: Sources): string[] {
  const importViolations = new Set<string>();
  const reexportViolations: string[] = [];
  const used = new Set<string>();
  const allowed = new Set([DESIGN_SYSTEM_BARREL, ...manifest.modules.flatMap(module => module.interfaces)]);
  const frozenReexports = new Set(manifest.frozenReexportFiles);
  const privateOwners = privateModulesByFile(manifest, sources);
  const privateNames = [...privateOwners.keys()].map(file => posix.basename(file).replace(/\.tsx?$/u, ""));
  const privateIndex = privateNames.includes("index");
  const frozenImports = new Map(manifest.modules.map(module => [
    module, new Set(module.frozenImports.map(entry => importKey(entry.importer, entry.target))),
  ]));
  for (const [importer, text] of sources) {
    // Resolution preserves the basename stem except for directory indexes and escaped specifiers.
    const checkImports = privateIndex || text.includes("\\") ||
      privateNames.some(name => text.includes(name) || importer.includes(name));
    const checkReexports = REEXPORT_ROOTS.some(root => importer.startsWith(root)) && !allowed.has(importer);
    if (!checkImports && !checkReexports) continue;
    const source = parse(importer, text);
    for (const specifier of checkImports ? specifiers(source) : []) {
      const target = resolveImport(importer, specifier, sources);
      if (target === undefined) continue;
      for (const module of privateOwners.get(target) ?? []) {
        if (module.privateImporters?.includes(importer) ?? importer.startsWith(`${module.folder}/`)) continue;
        const key = importKey(importer, target);
        if (module.privateImporters === undefined && frozenImports.get(module)?.has(key)) used.add(key);
        else importViolations.add(`${importer}: imports private ${target}; import ${module.interfaces.join(" or ")} instead.`);
      }
    }
    if (!checkReexports) continue;
    const reexportOnly = isReexportOnly(source);
    if (reexportOnly && !frozenReexports.has(importer)) {
      reexportViolations.push(`${importer}: only re-exports. Import the owning file directly, or list it as a module interface in ${MANIFEST_PATH}.`);
    } else if (!reexportOnly && frozenReexports.has(importer)) {
      reexportViolations.push(`${importer}: frozen re-export-only file no longer only re-exports. Remove the entry.`);
    }
  }
  for (const module of manifest.modules) {
    for (const entry of module.frozenImports) {
      if (!used.has(importKey(entry.importer, entry.target))) {
        importViolations.add(`${module.folder}: frozen import ${entry.importer} -> ${entry.target} no longer exists. Remove the entry.`);
      }
    }
  }
  for (const file of frozenReexports) {
    if (!sources.has(file)) reexportViolations.push(`${file}: frozen re-export-only file no longer exists. Remove the entry.`);
  }
  return [...importViolations, ...reexportViolations];
}

type Tree = Pick<Sources, "has" | "get">;

function importsOnDevelopment(importer: string, target: string, development: Tree): boolean {
  const text = development.get(importer);
  return text !== undefined &&
    specifiers(parse(importer, text)).some(specifier => resolveImport(importer, specifier, development) === target);
}

// Entries new to the manifest must already exist on development; frozen lists only shrink.
function auditShrink(head: Manifest, base: Manifest, development: Tree): string[] {
  const violations: string[] = [];
  for (const file of head.frozenReexportFiles) {
    if (base.frozenReexportFiles.includes(file)) continue;
    const text = development.get(file);
    if (text === undefined || !isReexportOnly(parse(file, text))) {
      violations.push(`${file}: not a re-export-only file on development; freeze only an existing one.`);
    }
  }
  for (const module of head.modules) {
    const previous = base.modules.find(entry => entry.folder === module.folder);
    for (const entry of module.frozenImports) {
      if (previous?.frozenImports.some(old => old.importer === entry.importer && old.target === entry.target)) continue;
      if (previous && isPrivate(entry.target, previous)) {
        violations.push(`${entry.importer} -> ${entry.target}: frozen import is not on development; the list can only shrink.`);
      } else if (!importsOnDevelopment(entry.importer, entry.target, development)) {
        violations.push(`${entry.importer} -> ${entry.target}: no such import on development; freeze only an existing import.`);
      }
    }
  }
  return violations;
}

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function auditDevelopment(head: Manifest, readGit = git): string[] {
  const commit = developmentRatchetBase(readGit);
  const paths = new Set(readGit(["ls-tree", "-r", "--name-only", commit, "--", ...IMPORT_ROOTS]).split("\n"));
  const read = (path: string) => paths.has(path) ? readGit(["show", `${commit}:${path}`]) : undefined;
  const base = paths.has(MANIFEST_PATH)
    ? manifestSchema.parse(JSON.parse(readGit(["show", `${commit}:${MANIFEST_PATH}`])))
    : { modules: [], frozenReexportFiles: [] };
  return auditShrink(head, base, { has: path => paths.has(path), get: read });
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
  return [...auditManifest(manifest, sources), ...auditSources(manifest, sources)];
}

describe("module interface lock", () => {
  it("keeps the checkout behind its listed module interfaces and shrinks frozen entries against development", () => {
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(MANIFEST_PATH, "utf8")));
    const files = gitVisibleFiles(IMPORT_ROOTS).filter(path => /\.tsx?$/u.test(path));
    const sources = new Map(files.map(path => [path, readFileSync(path, "utf8")]));
    assert.ok(manifest.modules.length > 0 && sources.size > 0, "the guard must scan listed modules and source files");
    const target = git(["config", "--local", "--default", "development", "--get", "relay.sizeCeilingsBase"]).trim();
    const violations = [
      ...auditManifest(manifest, sources),
      ...auditSources(manifest, sources),
      ...(target === "development" ? auditDevelopment(manifest) : []),
    ];
    assert.deepEqual(violations, [], violations.join("\n"));
  });

  it("keeps a task's frozen imports when development removes them after the task branches", () => {
    const cwd = mkdtempSync(join(tmpdir(), "relay-module-interfaces-"));
    const readGit: typeof git = args => execFileSync("git", args, { cwd, encoding: "utf8" });
    const manifestPath = join(cwd, MANIFEST_PATH);
    const frozen = { importer: "src/outside.ts", target: "src/kit/helper.ts" };
    const base: Manifest = { modules: [{ ...KIT, frozenImports: [frozen] }], frozenReexportFiles: [] };
    const cleaned: Manifest = { ...base, modules: [KIT] };
    const commit = (manifest: Manifest) => {
      writeFileSync(manifestPath, JSON.stringify(manifest));
      readGit(["add", MANIFEST_PATH]);
      readGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Set frozen imports"]);
    };
    try {
      readGit(["init", "-q", "-b", "development"]);
      mkdirSync(dirname(manifestPath), { recursive: true });
      commit(base);
      commit(cleaned);
      readGit(["update-ref", DEVELOPMENT_REF, "HEAD"]);
      readGit(["switch", "-q", "-c", "task", "HEAD^1"]);
      commit(base);
      assert.deepEqual(auditShrink(base, cleaned, new Map()), [
        "src/outside.ts -> src/kit/helper.ts: frozen import is not on development; the list can only shrink.",
      ]);
      assert.deepEqual(auditDevelopment(base, readGit), []);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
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
    "export const load = () => import(/* lazy */ `./kit/\\u0068elper.js`);",
  ])("rejects the private import form %s", (text) => {
    assert.deepEqual(fixture({ "src/outside.ts": text }), [
      "src/outside.ts: imports private src/kit/helper.ts; import src/kit/kit.ts instead.",
    ]);
  });

  it("rejects a directory import that resolves to a private index", () => {
    const module = { ...KIT, private: [...KIT.private, "src/kit/index.ts"] };
    assert.deepEqual(fixture({
      "src/kit/index.ts": fixtureText("kit/helper"),
      "tests/outside.ts": "import \"../src/kit\";",
    }, module), [
      "tests/outside.ts: imports private src/kit/index.ts; import src/kit/kit.ts instead.",
    ]);
  });

  it("lets only the module's own files use its private files", () => {
    const sibling = fixtureText("outside-private").replace("./kit/helper.js", "./helper.js");
    assert.deepEqual(fixture({ "src/kit/other.ts": sibling }), []);
    const mirrored = fixtureText("outside-private").replace("./kit/helper.js", "../../src/kit/helper.js");
    assert.deepEqual(fixture({ "tests/kit/helper.test.ts": mirrored }), [
      "tests/kit/helper.test.ts: imports private src/kit/helper.ts; import src/kit/kit.ts instead.",
    ]);
    const frozen = { ...KIT, frozenImports: [{ importer: "tests/kit/helper.test.ts", target: "src/kit/helper.ts" }] };
    assert.deepEqual(fixture({ "tests/kit/helper.test.ts": mirrored }, frozen), []);
  });

  it("allows only the listed importer when private imports are restricted", () => {
    const module = { ...KIT, privateImporters: ["src/kit/kit.ts"] };
    const privateImport = fixtureText("outside-private").replace("./kit/helper.js", "./helper.js");
    assert.deepEqual(fixture({ "src/kit/kit.ts": privateImport }, module), []);
    assert.deepEqual(fixture({ "src/kit/kit.ts": privateImport, "src/kit/other.ts": privateImport }, module), [
      "src/kit/other.ts: imports private src/kit/helper.ts; import src/kit/kit.ts instead.",
    ]);
  });

  it.each([
    "action-list-ui-registry",
    "rrss-finalization-ui-registry",
    "rrss-identity-ui-registry",
    "rrss-read-ui-registry",
  ])("allows only the Kuali UI registry to import %s", (fragment) => {
    const folder = "src/backend/systems/kuali/driver";
    const registry = `${folder}/ui-registry.ts`;
    const target = `${folder}/${fragment}.ts`;
    const sibling = `${folder}/interpreter.ts`;
    const outside = "tests/outside.ts";
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(MANIFEST_PATH, "utf8")));
    const module = manifest.modules.find((entry) => entry.folder === folder);
    assert.ok(module, "the Kuali UI registry module must be registered");
    const sources = new Map([
      [target, "export const rows = {};"],
      [registry, `import "./${fragment}.js";`],
      [sibling, `import "./${fragment}.js";`],
      [outside, `import "../${folder}/${fragment}.js";`],
    ]);
    assert.deepEqual(auditSources({ modules: [module], frozenReexportFiles: [] }, sources), [
      `${sibling}: imports private ${target}; import ${registry} instead.`,
      `${outside}: imports private ${target}; import ${registry} instead.`,
    ]);
  });

  it("allows only the evidence classification registry to import domain rows", () => {
    const registry = "src/models/trust/evidence-classification.ts";
    const folder = "src/models/trust/evidence-classification";
    const target = `${folder}/onboarding.ts`;
    const sibling = `${folder}/onbase.ts`;
    const outside = "tests/outside.ts";
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(MANIFEST_PATH, "utf8")));
    const modules = manifest.modules.filter((module) => module.folder === posix.dirname(registry));
    const sources = new Map([
      [target, "export const onboardingRows = Object.freeze([]);"],
      [registry, 'import "./evidence-classification/onboarding.js";'],
      [sibling, 'import "./onboarding.js";'],
      [outside, `import "../${folder}/onboarding.js";`],
    ]);
    assert.deepEqual(auditSources({ modules, frozenReexportFiles: [] }, sources), [
      `${sibling}: imports private ${target}; import ${registry} instead.`,
      `${outside}: imports private ${target}; import ${registry} instead.`,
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
    const initialized = `import "./register-runtime.js";\n${fixtureText("reexport-only")}`;
    assert.deepEqual(fixture({ "src/initialized.ts": initialized }), []);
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

  it("freezes only re-export files and imports that already exist on development", () => {
    const base: Manifest = { modules: [KIT], frozenReexportFiles: ["src/old.ts"] };
    const development = new Map([
      ["src/kit/kit.ts", fixtureText("kit/kit")],
      ["src/kit/helper.ts", fixtureText("kit/helper")],
      ["src/kit/extra.ts", "export const extra = 1;\n"],
      ["src/outside.ts", fixtureText("outside-interface")],
      ["src/legacy.ts", fixtureText("outside-private").replace("./kit/helper.js", "./kit/extra.js")],
      ["src/barrel.ts", fixtureText("reexport-only")],
      ["src/converted.ts", fixtureText("outside-interface")],
    ]);
    assert.deepEqual(auditShrink({ modules: [KIT], frozenReexportFiles: ["src/barrel.ts"] }, base, development), []);
    assert.deepEqual(auditShrink({ modules: [KIT], frozenReexportFiles: ["src/new.ts", "src/converted.ts"] }, base, development), [
      "src/new.ts: not a re-export-only file on development; freeze only an existing one.",
      "src/converted.ts: not a re-export-only file on development; freeze only an existing one.",
    ]);
    const added = { importer: "src/outside.ts", target: "src/kit/helper.ts" };
    assert.deepEqual(auditShrink({ modules: [{ ...KIT, frozenImports: [added] }], frozenReexportFiles: [] }, base, development), [
      "src/outside.ts -> src/kit/helper.ts: frozen import is not on development; the list can only shrink.",
    ]);
    const existing = { importer: "src/legacy.ts", target: "src/kit/extra.ts" };
    const listedNow = { ...KIT, private: [...KIT.private, "src/kit/extra.ts"], frozenImports: [existing] };
    assert.deepEqual(auditShrink({ modules: [listedNow], frozenReexportFiles: [] }, base, development), []);
    const newModule = { ...KIT, folder: "src/new", frozenImports: [added] };
    assert.deepEqual(auditShrink({ modules: [newModule], frozenReexportFiles: [] }, base, development), [
      "src/outside.ts -> src/kit/helper.ts: no such import on development; freeze only an existing import.",
    ]);
  });
});
