import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "vitest";

import { CHILD_ONLY_WORKFLOW_MODULES, WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { STEP_PROOF_MODULES } from "../../../src/backend/app/registries/step-proof-modules.js";
import { auditWorkflowModuleRoles, type WorkflowRoleView } from "../../../src/workflow-kit/validation/workflow-module-audit.js";
import { defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";

import {
  auditPathRuleSingleSource, auditWorkflowLayout, childrenOf, collectWorkflowLayoutTree, PATH_RULE_CONSUMERS, type WorkflowLayoutModule,
} from "./workflow-layout-audit.js";

function fixtureDescriptor(id: string): string {
  return `export const descriptor = defineWorkflowDescriptor({ id: "${id}", version: 1 });\n`;
}
function fixtureWorkflow(id: string): string {
  return `export const workflow = defineWorkflow({ id: "${id}", version: 1 });\n`;
}
const FIXTURE_MODULE = "export const module = { role: \"fixture\" };\n";

function cleanFixtureFiles(): Record<string, string> {
  return {
    "src/workflows/registry.ts": "export const PUBLIC_WORKFLOWS = [];\n",
    "src/workflows/solo/workflow.ts": fixtureWorkflow("solo"),
    "src/workflows/solo/index.ts": "export const registration = {};\n",
    "src/workflows/combo/workflow.ts": fixtureWorkflow("combo"),
    "src/workflows/combo/index.ts": "export const registration = {};\n",
    "src/workflows/combo/steps/step-one/step.ts": fixtureWorkflow("combo-harness"),
  };
}

function cleanFixtureModules(): WorkflowLayoutModule[] {
  return [
    {
      id: "solo",
      role: defineWorkflowRole({ kind: "standalone" }),
      timelineDeclared: false,
      timelineKeys: [],
    },
    {
      id: "combo",
      role: defineWorkflowRole({ kind: "composition" }),
      timelineDeclared: true,
      timelineKeys: ["step-one", "step-two"],
    },
    {
      id: "combo-harness",
      role: defineWorkflowRole({ kind: "chunk-harness", of: "combo", step: "step-one" }),
      timelineDeclared: false,
      timelineKeys: [],
    },
  ];
}

interface LayoutFixture {
  readonly name: string;
  readonly arm: "a" | "b";
  readonly files: Record<string, string>;
  readonly modules: readonly WorkflowLayoutModule[];
  readonly expected: RegExp;
}

function withFiles(mutate: (files: Record<string, string>) => void): Record<string, string> {
  const files = cleanFixtureFiles();
  mutate(files);
  return files;
}

const FIXTURES: readonly LayoutFixture[] = [
  {
    name: "stray-top-level-folder",
    arm: "a",
    files: withFiles((files) => { files["src/workflows/orphan/module.ts"] = FIXTURE_MODULE; }),
    modules: cleanFixtureModules(),
    expected: /src\/workflows\/orphan\/ sits at the top level .* no registered workflow is addressed there/s,
  },
  {
    name: "stray-top-level-file",
    arm: "a",
    files: withFiles((files) => { files["src/workflows/helpers.ts"] = "export const HELP = 1;\n"; }),
    modules: cleanFixtureModules(),
    expected: /src\/workflows\/helpers\.ts sits directly under src\/workflows\//,
  },
  {
    name: "missing-workflow-folder",
    arm: "a",
    files: withFiles((files) => {
      delete files["src/workflows/solo/workflow.ts"];
      delete files["src/workflows/solo/index.ts"];
    }),
    modules: cleanFixtureModules(),
    expected: /workflow solo \(role standalone\) is addressed to src\/workflows\/solo\/, which does not exist/,
  },
  {
    name: "folder-also-authors-descriptor",
    arm: "a",
    files: withFiles((files) => { files["src/workflows/solo/descriptor.ts"] = fixtureDescriptor("solo"); }),
    modules: cleanFixtureModules(),
    expected: /^workflow solo authors src\/workflows\/solo\/descriptor\.ts beside src\/workflows\/solo\/workflow\.ts; a workflow folder holds exactly its one workflow\.ts$/,
  },
  {
    name: "folder-missing-workflow-ts",
    arm: "a",
    files: withFiles((files) => {
      delete files["src/workflows/solo/workflow.ts"];
      files["src/workflows/solo/descriptor.ts"] = fixtureDescriptor("solo");
      files["src/workflows/solo/module.ts"] = FIXTURE_MODULE;
    }),
    modules: cleanFixtureModules(),
    expected: /workflow solo must author src\/workflows\/solo\/workflow\.ts, which is missing/,
  },
  {
    name: "harness-folder-authors-module-ts",
    arm: "a",
    files: withFiles((files) => { files["src/workflows/combo/steps/step-one/module.ts"] = FIXTURE_MODULE; }),
    modules: cleanFixtureModules(),
    expected: /workflow combo-harness authors src\/workflows\/combo\/steps\/step-one\/module\.ts beside src\/workflows\/combo\/steps\/step-one\/step\.ts/,
  },
  {
    name: "step-identities-authored-beside-workflow-ts",
    arm: "a",
    files: withFiles((files) => {
      files["src/workflows/combo/steps/step-one/nodes.ts"] = "export const NODES = [];\n";
      files["src/workflows/combo/steps/step-one/omission.ts"] = "export const STEP = { key: \"step-one\" };\n";
    }),
    modules: cleanFixtureModules(),
    expected: /workflow combo-harness authors src\/workflows\/combo\/steps\/step-one\/nodes\.ts beside .*\n.*authors src\/workflows\/combo\/steps\/step-one\/omission\.ts beside/,
  },
  {
    name: "workflow-ts-declares-another-id",
    arm: "a",
    files: withFiles((files) => {
      files["src/workflows/combo/steps/step-one/step.ts"] = fixtureWorkflow("somebody-else");
    }),
    modules: cleanFixtureModules(),
    expected: /declares workflow id somebody-else, but the module addressed there is combo-harness/,
  },
  {
    name: "unreadable-workflow-ts",
    arm: "a",
    files: withFiles((files) => {
      files["src/workflows/combo/workflow.ts"] = "export const workflow = buildIt({ id: someId });\n";
    }),
    modules: cleanFixtureModules(),
    expected: /workflow\.ts: workflow source needs exactly one string-literal descriptor id/,
  },
  {
    name: "nested-below-a-step-folder",
    arm: "a",
    files: withFiles((files) => {
      files["src/workflows/combo/steps/step-one/deeper/notes.ts"] = "export const NOTE = 1;\n";
    }),
    modules: cleanFixtureModules(),
    expected: /src\/workflows\/combo\/steps\/step-one\/deeper\/ is nested below a step folder/,
  },
  {
    name: "step-folder-without-a-group",
    arm: "b",
    files: withFiles((files) => {
      files["src/workflows/combo/steps/step-three/step.ts"] = fixtureWorkflow("combo-harness-three");
    }),
    modules: [
      ...cleanFixtureModules(),
      {
        id: "combo-harness-three",
        role: defineWorkflowRole({ kind: "chunk-harness", of: "combo", step: "step-three" }),
        timelineDeclared: false,
        timelineKeys: [],
      },
    ],
    expected: /src\/workflows\/combo\/steps\/step-three\/ is a step folder combo does not declare as a timeline group — it declares: step-one, step-two/,
  },
  {
    name: "step-folder-without-a-harness",
    arm: "b",
    files: withFiles((files) => { files["src/workflows/combo/steps/step-two/nodes.ts"] = "export const NODES = [];\n"; }),
    modules: cleanFixtureModules(),
    expected: /src\/workflows\/combo\/steps\/step-two\/ holds no retained chunk-harness; a step folder exists only to hold the harness that proves the step/,
  },
  {
    name: "undeclared-timeline-with-a-step-folder",
    arm: "b",
    files: withFiles((files) => { files["src/workflows/solo/steps/only-step/step.ts"] = fixtureWorkflow("solo-step"); }),
    modules: cleanFixtureModules(),
    expected: /workflow solo declares no timeline .* holds step folder\(s\) only-step/,
  },
];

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
