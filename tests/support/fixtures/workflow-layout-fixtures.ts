import { defineWorkflowRole, type WorkflowModuleRole } from "../../../src/workflow-kit/validation/module-role.js";

export interface WorkflowLayoutModule {
  readonly id: string;
  readonly role: WorkflowModuleRole;
  readonly timelineDeclared: boolean;
  readonly timelineKeys: readonly string[];
}

function fixtureDescriptor(id: string): string {
  return `export const descriptor = defineWorkflowDescriptor({ id: "${id}", version: 1 });\n`;
}
function fixtureWorkflow(id: string): string {
  return `export const workflow = defineWorkflow({ id: "${id}", version: 1 });\n`;
}
const FIXTURE_MODULE = "export const module = { role: \"fixture\" };\n";

export function cleanFixtureFiles(): Record<string, string> {
  return {
    "src/workflows/registry.ts": "export const PUBLIC_WORKFLOWS = [];\n",
    "src/workflows/solo/workflow.ts": fixtureWorkflow("solo"),
    "src/workflows/solo/index.ts": "export const registration = {};\n",
    "src/workflows/combo/workflow.ts": fixtureWorkflow("combo"),
    "src/workflows/combo/index.ts": "export const registration = {};\n",
    "src/workflows/combo/steps/step-one/step.ts": fixtureWorkflow("combo-harness"),
  };
}

export function cleanFixtureModules(): WorkflowLayoutModule[] {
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

export const FIXTURES: readonly LayoutFixture[] = [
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

export const step = "src/workflows/combo/steps/step-one";
export function stepHelperFiles(source = 'import "./read-input.js";') {
  return {
    ...cleanFixtureFiles(),
    [step + "/step.ts"]: source + "\n" + fixtureWorkflow("combo-harness"),
    [step + "/read-input.ts"]: 'export type Input = string; export { value } from "./parse.js";',
    [step + "/parse.ts"]: "export const value = 1;",
  };
}

const privatePath = '"../workflows/combo/steps/step-one/read-input.js"';

export const outsideNonTargets = [
  `class Loader { #target = ${privatePath}; load() { return import(this.#target); } }`,
  'void import("../workflows/combo/workflow.js");',
  'void import(flag ? "./public.js" : externalPath);',
  'const directory = "workflows/"; void import(target);',
];

export const outsideNonLiteralImports = [
  'class Loader { #parse = "./public.js"; load() { return import(this.#parse); } }',
  `void import((target ??= "") && ${privatePath});`,
  `void import(0n && ${privatePath});`,
  `function load(undefined) { return import(undefined && ${privatePath}); }`,
  'void import("workflows/" + target);',
  'void import(prefix + "read-input.js");',
  'void import(parseTarget);',
  'void import(`./${target}/parse.js`);',
  'type Input = import(("../workflows/combo/steps/step-one/read-input.js")).Input;',
  `void import("./public.js" || ${privatePath});`,
  `void import(0 ?? ${privatePath});`,
  `void import(false && ${privatePath});`,
  `void import(true ? "./public.js" : ${privatePath});`,
  `void import("" ? ${privatePath} : "./public.js");`,
  `void import(${privatePath} && "./public.js");`,
  `void import(${privatePath} + ".other");`,
  'void import("./public.js" as string | "../workflows/combo/steps/step-one/read-input.js");',
  'void import(check("../workflows/combo/steps/step-one/read-input.js") ? "./a.js" : "./b.js");',
  `void import("" || ${privatePath});`,
  `void import(true && ${privatePath});`,
  `void import(null ?? ${privatePath});`,
  `void import(false ? "./public.js" : ${privatePath});`,
  `void import(flag || ${privatePath});`,
  `void import(flag && ${privatePath});`,
  `void import(flag ?? ${privatePath});`,
  'void import("../workflows/combo/steps/step-" + "one/" + "read-input.js");',
  'void import(`../workflows/combo/steps/${"step-one"}/${"read-input"}.js`);',
  'void import(("../workflows/combo/steps/step-one/read-input.js"));',
  'void import(flag ? "./public.js" : "../workflows/combo/steps/step-one/read-input.js" as string);',
];

export const outsideHelperImports: [string, string][] = [
  ["src/workflows/combo/tasks/input.ts", 'type Input = import("../steps/step-one/read-input.js").Input;'],
  ["src/workflows/combo/index.ts", 'void import("./steps/step-one/read-input.js");'],
  ["src/workflows/combo/workflow.ts", 'import "./steps/step-one/read-input.js";'],
  ["src/workflows/combo/steps/step-two/step.ts", 'export * from "../step-one/parse.js";'],
  ["src/workflows/solo/workflow.ts", 'import type { Input } from "../combo/steps/step-one/read-input.js";'],
  ["src/backend/probe.js", `void import(${privatePath});`],
  ["src/backend/probe.ts", 'void import("../workflows/combo/steps/step-one/parse.js");'],
  ["src/dashboard/probe.ts", 'export * from "@/../workflows/combo/steps/step-one/parse.js";'],
  ["tests/probe.ts", 'import "../src/workflows/combo/steps/step-one/parse.js";'],
];

export const localHelperImports = [
  'void import("./read-input.js");',
  'type Input = import("./read-input.js").Input;',
];

export const invalidWorkflowImports = [
  'void import("./read-" + "input.js");',
  'void import(`./${"read-input"}.js`);',
  'void import(("./read-input.js"));',
  'void import("./read-input.js" as string);',
  'void import("./read-input.js" satisfies string);',
  'void import("./read-input.js"!);',
  'void import(target);',
  'type Input = import(`./read-input.js`).Input;',
  'type Input = import(("./read-input.js")).Input;',
  'type Input = import(Target).Input;',
  'void import(`./read-input.js`);',
];

const forbiddenPackage = "playwright";

export const unsafeHelperImports: [string, RegExp][] = [
  ['void import(`../../../../backend/systems/crm/driver.js`);', /read-input\.ts:1: .*bare string literal/u],
  ['void import("../../../../backend/systems/crm/driver.js");', /reaches src\/backend\/systems\/crm\/driver\.ts, which is outside the bundle-safe roots/u],
  [`void import("${forbiddenPackage}");`, /read-input\.ts: value-imports "playwright" outside zod/u],
  [`void import((\`${forbiddenPackage}\`));`, /read-input\.ts:1: .*bare string literal/u],
];
