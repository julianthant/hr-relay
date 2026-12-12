import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "vitest";

import { CHILD_ONLY_WORKFLOW_MODULES, WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { STEP_PROOF_MODULES } from "../../../src/backend/app/registries/step-proof-modules.js";
import { auditWorkflowModuleRoles, type WorkflowRoleView } from "../../../src/workflow-kit/validation/workflow-module-audit.js";
import { defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { normalizeSourcePath } from "../../../scripts/build/workflow-source.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import {
  auditPathRuleSingleSource, auditWorkflowLayout, childrenOf, collectWorkflowLayoutTree, importPath, PATH_RULE_CONSUMERS,
} from "./workflow-layout-audit.js";
import {
  cleanFixtureFiles, cleanFixtureModules, FIXTURES, invalidWorkflowImports, localHelperImports, outsideHelperImports,
  outsideNonLiteralImports, outsideNonTargets, step, stepHelperFiles, type WorkflowLayoutModule,
} from "../../support/fixtures/workflow-layout-fixtures.js";

function fixtureViolations(files: Record<string, string>, modules: readonly WorkflowLayoutModule[] = cleanFixtureModules()) {
  const root = mkdtempSync(join(tmpdir(), "hrauto-workflow-layout-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return auditWorkflowLayout(modules, collectWorkflowLayoutTree(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
  const helpers = stepHelperFiles();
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
    assert.deepEqual(fixtureViolations(cleanFixtureFiles()), []);
  });

  it("resolves native Windows fixture paths in the step folder", () => {
    const path = normalizeSourcePath("src\\workflows\\combo\\steps\\step-one\\step.ts");
    assert.equal(importPath(path, "./read-input.js"), step + "/read-input.js");
  });

  it("allows private helpers reached directly and transitively from step.ts", () => {
    assert.deepEqual(fixtureViolations(helpers), []);
  });

  it.each(["BadName", "two--words", "name.test"])("rejects an imported non-kebab helper %s", name => {
    const violations = fixtureViolations({
      ...helpers,
      [step + "/read-input.ts"]: `import "./${name}.js";`,
      [step + "/" + name + ".ts"]: "export {};",
    });
    assert.ok(violations.some(message => message.includes(step + "/" + name + ".ts")));
  });

  it.each(localHelperImports)("allows the same-step reference %s", source => {
    assert.deepEqual(fixtureViolations(stepHelperFiles(source)), []);
  });

  it.each(invalidWorkflowImports)("names the workflow file and line for %s without helpers", source => {
    const path = "src/workflows/solo/index.ts";
    const violations = fixtureViolations({ ...cleanFixtureFiles(), [path]: "const target = 'x';\n" + source });
    assert.deepEqual(violations, [path + ":2: module reference must be a bare string literal"]);
  });

  it.each(outsideNonTargets)("allows an unrelated outside import in %s", source => {
    assert.deepEqual(fixtureViolations({ ...helpers, "src/backend/probe.ts": source }), []);
  });

  it.each(outsideNonLiteralImports)("refuses a possible outside helper reference in %s", source => {
    const path = "src/backend/probe.ts";
    const violations = fixtureViolations({ ...helpers, [path]: "\n" + source });
    assert.deepEqual(violations, [path + ":2: non-literal import argument may reach a workflow private helper"]);
  });

  it.each(outsideHelperImports)("names the outside importer %s and the private step helper", (path, source) => {
    const violations = fixtureViolations({ ...helpers, [path]: source + (cleanFixtureFiles()[path] ?? "") });
    assert.ok(violations.some(message => message.includes(path) && message.includes("private step helper")
      && message.includes(step + "/")), violations.join("\n"));
  });

  for (const fixture of FIXTURES) {
    it(`arm (${fixture.arm}): refuses ${fixture.name}`, () => {
      assert.deepEqual(fixtureViolations(cleanFixtureFiles()), [],
        "the clean fixture tree must pass, or the violating fixtures prove nothing");
      const violations = fixtureViolations(fixture.files, fixture.modules);
      assert.ok(violations.length > 0, `${fixture.name} produced no violation`);
      assert.match(violations.join("\n"), fixture.expected);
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
