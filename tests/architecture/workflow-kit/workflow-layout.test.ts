import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "vitest";

import { CHILD_ONLY_WORKFLOW_MODULES, WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { STEP_PROOF_MODULES } from "../../../src/backend/app/registries/step-proof-modules.js";
import { auditWorkflowModuleRoles, type WorkflowRoleView } from "../../../src/workflow-kit/validation/workflow-module-audit.js";
import { defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { workflowSourceFolder, workflowSourcePath } from "../../../src/workflow-kit/validation/source-layout.js";
import { declaredWorkflowId } from "../../../scripts/build/workflow-source.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { cleanFixtureFiles, cleanFixtureModules, FIXTURES, type WorkflowLayoutModule } from "./workflow-layout-fixtures.js";

const WORKFLOWS_ROOT = "src/workflows";
const TOP_LEVEL_FILES = new Set(["registry.ts", "AGENTS.md"]);

type SourceDeclaration = { readonly value: string } | { readonly unreadable: string };

export interface WorkflowLayoutTree {
  readonly directories: readonly string[];
  readonly files: readonly string[];
  readonly declaredIds: ReadonlyMap<string, SourceDeclaration>;
}

function readDeclaration(read: () => string): SourceDeclaration {
  try {
    return { value: read() };
  } catch (error) {
    return { unreadable: error instanceof Error ? error.message : String(error) };
  }
}

export function collectWorkflowLayoutTree(root: string): WorkflowLayoutTree {
  const directories: string[] = [];
  const files: string[] = [];
  const declaredIds = new Map<string, SourceDeclaration>();

  function walk(relative: string): void {
    for (const name of readdirSync(join(root, relative)).sort()) {
      const child = `${relative}/${name}`;
      if (statSync(join(root, child)).isDirectory()) {
        directories.push(child);
        walk(child);
        continue;
      }
      files.push(child);
      if (name === "workflow.ts" || name === "step.ts") {
        declaredIds.set(child, readDeclaration(() => declaredWorkflowId(join(root, child))));
      }
    }
  }

  if (existsSync(join(root, WORKFLOWS_ROOT))) walk(WORKFLOWS_ROOT);
  return { directories, files, declaredIds };
}

function depth(path: string): number {
  return path.split("/").length - WORKFLOWS_ROOT.split("/").length;
}

function childrenOf(paths: readonly string[], parent: string): readonly string[] {
  return paths.filter((path) => dirname(path) === parent).map((path) => path.slice(parent.length + 1));
}

export function auditWorkflowLayout(
  modules: readonly WorkflowLayoutModule[],
  tree: WorkflowLayoutTree,
): readonly string[] {
  const violations: string[] = [];
  const directories = new Set(tree.directories);
  const files = new Set(tree.files);

  const addressed = new Map<string, string>();
  for (const module of modules) {
    const folder = workflowSourceFolder(module.id, module.role);
    addressed.set(folder, module.id);
    if (!directories.has(folder)) {
      violations.push(
        `workflow ${module.id} (role ${module.role.kind}) is addressed to ${folder}/, which does not exist`,
      );
      continue;
    }

    const entryPath = workflowSourcePath(module.id, module.role);
    if (!files.has(entryPath)) violations.push(`workflow ${module.id} must author ${entryPath}, which is missing`);
    for (const name of childrenOf(tree.files, folder)) {
      if (name === (module.role.kind === "chunk-harness" ? "step.ts" : "workflow.ts")) continue;
      if (module.role.kind !== "chunk-harness" && name === "task-registry.ts") continue;
      if (module.role.kind !== "chunk-harness" && name === "index.ts") continue;
      violations.push(
        `workflow ${module.id} authors ${folder}/${name} beside ${entryPath}; a workflow folder holds exactly its `
        + `one ${module.role.kind === "chunk-harness" ? "step.ts" : "workflow.ts"}`,
      );
    }
    const declared = tree.declaredIds.get(entryPath);
    if (declared === undefined) continue;
    if ("unreadable" in declared) {
      violations.push(`${entryPath}: ${declared.unreadable}`);
    } else if (declared.value !== module.id) {
      violations.push(
        `${entryPath} declares workflow id ${declared.value}, but the module `
        + `addressed there is ${module.id}; a folder holds the workflow its role names (§1.2.2)`,
      );
    }
  }

  for (const directory of tree.directories) {
    if (depth(directory) === 1 && addressed.get(directory) === undefined) {
      violations.push(
        `${directory}/ sits at the top level of ${WORKFLOWS_ROOT}/ but no registered workflow is addressed there; `
        + "a top-level folder is a rail entry (§1.2.2 rule 1)",
      );
    }
    if (depth(directory) === 4) {
      violations.push(
        `${directory}/ is nested below a step folder; the ${WORKFLOWS_ROOT}/ tree is exactly three levels deep — `
        + "a workflow folder, steps/, and its step folders (§1.2.2)",
      );
    }
  }
  for (const file of tree.files) {
    if (depth(file) !== 1 || TOP_LEVEL_FILES.has(file.slice(WORKFLOWS_ROOT.length + 1))) continue;
    violations.push(
      `${file} sits directly under ${WORKFLOWS_ROOT}/; only ${[...TOP_LEVEL_FILES].join(", ")} and registered `
      + "workflow folders may (§1.2.2 rule 1)",
    );
  }

  for (const module of modules) {
    if (module.role.kind === "chunk-harness") continue;
    const folder = workflowSourceFolder(module.id, module.role);
    if (!directories.has(folder)) continue;
    const stepsFolder = `${folder}/steps`;
    const subFolders = childrenOf(tree.directories, stepsFolder);
    for (const stray of childrenOf(tree.directories, folder).filter((name) => name !== "steps" && name !== "tasks")) {
      violations.push(`${folder}/${stray}/ is outside the steps/ folder`);
    }
    if (!module.timelineDeclared) {
      if (subFolders.length > 0) {
        violations.push(
          `workflow ${module.id} declares no timeline (the per-node default) but ${folder}/ holds step `
          + `folder(s) ${subFolders.join(", ")}; a step folder is a DECLARED category (§1.2.2 rule 2)`,
        );
      }
      continue;
    }
    const declaredKeys = new Set(module.timelineKeys);
    for (const name of subFolders) {
      if (!declaredKeys.has(name)) {
        violations.push(
          `${stepsFolder}/${name}/ is a step folder ${module.id} does not declare as a timeline group — `
          + `it declares: ${module.timelineKeys.join(", ")}`,
        );
        continue;
      }

      const harness = addressed.get(`${stepsFolder}/${name}`);
      if (harness === undefined) {
        violations.push(
          `${stepsFolder}/${name}/ holds no retained chunk-harness; a step folder exists only to hold the harness `
          + "that proves the step",
        );
      }
    }
  }

  return violations;
}

export const PATH_RULE_CONSUMERS = [
  "tests/architecture/workflow-kit/descriptor-coverage.test.ts",
] as const;

export function auditPathRuleSingleSource(sources: ReadonlyMap<string, string>): readonly string[] {
  const violations: string[] = [];
  for (const [path, source] of sources) {
    if (!/from "(?:\.\.\/)+src\/workflow-kit\/validation\/source-layout\.js"/.test(source)) {
      violations.push(
        `${path} must derive a descriptor's path from src/workflow-kit/validation/source-layout.ts (§1.2.2 arm d)`,
      );
    }
    if (/`[^`]*src\/workflows\/\$\{/.test(source)) {
      violations.push(
        `${path} builds a ${WORKFLOWS_ROOT}/ path by interpolation; the path-from-role rule lives in `
        + "src/workflow-kit/validation/source-layout.ts and nowhere else (§1.2.2 arm d)",
      );
    }
  }
  return violations;
}

function writeFixtureTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "hrauto-workflow-layout-"));
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

function registeredLayoutModules(): readonly WorkflowLayoutModule[] {
  return [...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES, ...STEP_PROOF_MODULES].map((module) => ({
    id: String(module.descriptor.id),
    role: module.role,
    timelineDeclared: module.descriptor.timelineDeclared,
    timelineKeys: module.descriptor.timeline.map((category) => category.key),
  }));
}

describe("workflow-layout — the src/workflows/ tree IS the rail and the timeline", () => {
  const repositoryTree = collectWorkflowLayoutTree(REPO_ROOT);

  it("arms (a) and (b): the real tree and the real registry agree, in both directions", () => {

    assert.ok(repositoryTree.directories.length > 0, "collector resolved no workflow folders");
    assert.ok(repositoryTree.declaredIds.size > 0, "collector read no workflow ids");
    assert.deepEqual(auditWorkflowLayout(registeredLayoutModules(), repositoryTree), []);
  });

  it("arm (b): the composition's step folders are exactly its harness-carrying declared groups, by name", () => {

    const modules = registeredLayoutModules();
    const separations = modules.find(({ id }) => id === "separations");
    assert.ok(separations !== undefined, "separations must stay registered");
    assert.equal(separations.timelineDeclared, true);
    const harnessSteps = modules
      .flatMap(({ role }) => (role.kind === "chunk-harness" && role.of === "separations" ? [role.step] : []))
      .toSorted();
    assert.deepEqual(childrenOf(repositoryTree.directories, "src/workflows/separations/steps").toSorted(), harnessSteps);
    assert.ok(harnessSteps.every((step) => separations.timelineKeys.includes(step)));
    assert.deepEqual(
      separations.timelineKeys.filter((key) => !harnessSteps.includes(key)),
      ["identity-review", "pending-termination"],
      "identity-review and pending-termination are proved inside the identity-check and ucpath-transaction harnesses and have no folder",
    );
  });

  it("a declared group with no harness needs no folder", () => {

    const root = writeFixtureTree(cleanFixtureFiles());
    try {
      assert.deepEqual(auditWorkflowLayout(cleanFixtureModules(), collectWorkflowLayoutTree(root)), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const step = "src/workflows/combo/steps/step-one";
  const helpers = {
    ...cleanFixtureFiles(),
    [step + "/step.ts"]: 'import "./read-input.js";\n' + cleanFixtureFiles()[step + "/step.ts"],
    [step + "/read-input.ts"]: 'export { value } from "./parse.js";',
    [step + "/parse.ts"]: "export const value = 1;",
  };

  it("allows private helpers reached directly and transitively from step.ts", () => {
    const root = writeFixtureTree(helpers);
    try {
      assert.deepEqual(auditWorkflowLayout(cleanFixtureModules(), collectWorkflowLayoutTree(root)), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["BadName", "two--words", "name.test"])("rejects an imported non-kebab helper %s", name => {
    const root = writeFixtureTree({
      ...helpers,
      [step + "/read-input.ts"]: `import "./${name}.js";`,
      [step + "/" + name + ".ts"]: "export {};",
    });
    try {
      const violations = auditWorkflowLayout(cleanFixtureModules(), collectWorkflowLayoutTree(root));
      assert.ok(violations.some(message => message.includes(step + "/" + name + ".ts")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["src/workflows/combo/workflow.ts", 'import "./steps/step-one/read-input.js";'],
    ["src/workflows/combo/steps/step-two/step.ts", 'export * from "../step-one/parse.js";'],
    ["src/workflows/solo/workflow.ts", 'import type { Input } from "../combo/steps/step-one/read-input.js";'],
    ["src/backend/probe.ts", 'void import("../workflows/combo/steps/step-one/parse.js");'],
    ["tests/probe.ts", 'import "../src/workflows/combo/steps/step-one/parse.js";'],
  ])("names the outside importer %s and the private step helper", (path, source) => {
    const root = writeFixtureTree({ ...helpers, [path]: source + (cleanFixtureFiles()[path] ?? "") });
    try {
      const violations = auditWorkflowLayout(cleanFixtureModules(), collectWorkflowLayoutTree(root));
      assert.ok(violations.some(message => message.includes(path) && message.includes("private step helper")
        && message.includes(step + "/")), violations.join("\n"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const fixture of FIXTURES) {
    it(`arm (${fixture.arm}): refuses ${fixture.name}`, () => {
      const clean = writeFixtureTree(cleanFixtureFiles());
      try {
        assert.deepEqual(
          auditWorkflowLayout(cleanFixtureModules(), collectWorkflowLayoutTree(clean)),
          [],
          "the clean fixture tree must pass, or the violating fixtures prove nothing",
        );
      } finally {
        rmSync(clean, { recursive: true, force: true });
      }

      const root = writeFixtureTree(fixture.files);
      try {
        const violations = auditWorkflowLayout(fixture.modules, collectWorkflowLayoutTree(root));
        assert.ok(violations.length > 0, `${fixture.name} produced no violation`);
        assert.match(violations.join("\n"), fixture.expected);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("arm (c): the registry's role audit is wired over the real modules and refuses a shared step", () => {
    assert.deepEqual(auditWorkflowModuleRoles([...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES, ...STEP_PROOF_MODULES]), []);

    const composition = WORKFLOW_MODULES.find(({ role }) => role.kind === "composition");
    const harnesses = STEP_PROOF_MODULES.filter(({ role }) => role.kind === "chunk-harness");
    assert.ok(composition !== undefined, "a composition must stay registered");
    const [first, second] = harnesses;
    assert.ok(first !== undefined && second !== undefined, "two step proofs must remain available");
    assert.ok(first.role.kind === "chunk-harness", "the first harness must carry its role");

    const collided: WorkflowRoleView[] = [
      { descriptor: composition.descriptor, role: composition.role },
      { descriptor: first.descriptor, role: first.role },
      { descriptor: second.descriptor, role: defineWorkflowRole({ ...first.role }) },
    ];
    const violations = auditWorkflowModuleRoles(collided);
    assert.ok(violations.length > 0, "two harnesses on one step must be refused");
    assert.match(
      violations.join("\n"),
      new RegExp(`workflows ${String(first.descriptor.id)} and ${String(second.descriptor.id)} both declare role chunk-harness`),
    );
    assert.match(violations.join("\n"), /is the one folder they would share/);
  });

  it("arm (d): both path-consuming guards derive the path from source-layout, and none rebuilds it", () => {
    const sources = new Map(PATH_RULE_CONSUMERS.map((path) =>
      [path, readFileSync(join(REPO_ROOT, path), "utf8")] as const));
    assert.equal(sources.size, PATH_RULE_CONSUMERS.length);
    assert.deepEqual(auditPathRuleSingleSource(sources), []);

    const violating = new Map([
      ["fixture/no-import.test.ts", "const path = descriptorPathFor(id);\n"],
      [
        "fixture/inline-rule.test.ts",
        "import { x } from \"../../../src/workflow-kit/validation/source-layout.js\";\n"
        + "const path = `src/workflows/${id}/descriptor.ts`;\n",
      ],
    ]);
    const violations = auditPathRuleSingleSource(violating);
    assert.equal(violations.length, 2, violations.join("; "));
    assert.match(violations.join("\n"), /no-import\.test\.ts must derive a descriptor's path from/);
    assert.match(violations.join("\n"), /inline-rule\.test\.ts builds a src\/workflows\/ path by interpolation/);
  });
});
