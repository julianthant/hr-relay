import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "vitest";
import { z } from "zod";
import { developmentRatchetBase, REPO_ROOT } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git } from "./helpers/development-ratchet.js";
import { SHAPE_ARM_RULES } from "./helpers/shape-arms.js";
import {
  auditShapeBaseline,
  auditShapeRatchet,
  measureDevelopmentShape,
  parseShapeBaseline,
  runShapeLint,
  SHAPE_LINT_CONFIG,
} from "./helpers/shape-lint.js";

const BASELINE_PATH = "tests/architecture/tooling/helpers/shape-baseline.json";
const SHAPE_ARMS_PATH = "tests/architecture/tooling/helpers/shape-arms.ts";
const RULE = "import/no-default-export";
const FILE = "src/example.ts";
const MOVED = "src/moved.ts";

const shapeConfigRules = z.object({ rules: z.record(z.string(), z.unknown()) });
const shapeConfig = shapeConfigRules.extend({ overrides: z.array(shapeConfigRules).default([]) });

function configuredRules(source: string): Set<string> {
  const config = shapeConfig.parse(JSON.parse(source));
  return new Set([config, ...config.overrides].flatMap(({ rules }) =>
    Object.keys(rules).map((rule) => rule.includes("/") ? rule : `eslint/${rule}`),
  ));
}

function priorArmRules(commit: string): Set<string> {
  if (git(["ls-tree", "--name-only", commit, "--", SHAPE_ARMS_PATH]).length === 0) return new Set();
  const source = git(["show", `${commit}:${SHAPE_ARMS_PATH}`]).toString("utf8");
  return new Set(Object.values(SHAPE_ARM_RULES).filter((rule) => source.includes(`"${rule}"`)));
}

function developmentShapeBaseline(): ReturnType<typeof parseShapeBaseline> {
  const commit = developmentRatchetBase(git);
  if (git(["ls-tree", "--name-only", commit, "--", BASELINE_PATH]).length === 0) {
    return measureDevelopmentShape(commit);
  }

  const base = parseShapeBaseline(git(["show", `${commit}:${BASELINE_PATH}`]).toString("utf8"));
  const priorRules = configuredRules(git(["show", `${commit}:${SHAPE_LINT_CONFIG}`]).toString("utf8"));
  for (const rule of priorArmRules(commit)) priorRules.add(rule);
  const currentRules = configuredRules(readFileSync(join(REPO_ROOT, SHAPE_LINT_CONFIG), "utf8"));
  const introduced = [...currentRules, ...Object.values(SHAPE_ARM_RULES)]
    .filter((rule) => !priorRules.has(rule) && !Object.hasOwn(base, rule));
  if (introduced.length === 0) return base;

  const measured = measureDevelopmentShape(commit);
  for (const rule of introduced) base[rule] = measured[rule] ?? {};
  return base;
}

describe("shape lint", () => {
  it("matches the checkout to its frozen counts and checks development ceilings", () => {
    const baseline = parseShapeBaseline(readFileSync(join(REPO_ROOT, BASELINE_PATH), "utf8"));
    const violations = auditShapeBaseline(runShapeLint(REPO_ROOT), baseline);
    if (developmentRatchetTarget() === "development") {
      violations.push(...auditShapeRatchet(baseline, developmentShapeBaseline(), BASELINE_PATH));
    }
    assert.deepEqual(violations, [], violations.join("\n"));
  });

  it("rejects missing ready time or RSS disguised as zero (#2604 ac39355ca3)", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-failure-defaults-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      copyFileSync(join(REPO_ROOT, SHAPE_LINT_CONFIG), join(root, SHAPE_LINT_CONFIG));
      for (const dir of ["scripts/bench", "scripts/test", "src", "tests", "electron"]) mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, "scripts/bench/start.ts"), "const ready = run.readyMs ?? 0; const rss = run.addedRssBytes || (0);");
      writeFileSync(join(root, "scripts/test/run.ts"), "const results = report?.rows ?? ([] as string[]);");
      writeFileSync(join(root, "scripts/bench/checked.ts"), 'if (!Number.isFinite(run.readyMs)) throw Error("readyMs"); const ready = run.readyMs;');
      writeFileSync(join(root, "tests/control.ts"), "const count = values.get(key) ?? 0;");
      assert.deepEqual(auditShapeBaseline(runShapeLint(root), {}), [
        "shape/failure-default: scripts/bench/start.ts has no baseline entry (found 2). Reject missing measurements or results explicitly.",
        "shape/failure-default: scripts/test/run.ts has no baseline entry (found 1). Reject missing measurements or results explicitly.",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports each enabled shape rule through the frozen-count audit", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-shape-lint-"));
    const codeLine = "  run();\n";
    const ignoredLines = "\n  // Comment-only line.\n";
    const nestedCallbacks = "run(() => run(() => run(() => {})))";
    const longTest = `import { it } from "vitest";\nit("allows a long nested callback", () => {\n${codeLine.repeat(48)}  ${nestedCallbacks};\n});`;
    const imports = Array.from({ length: 20 }, (_, index) => `import { dep${index} } from "./dep-${index}.js";`).join("\n");
    const extraImport = `\nimport { extra, type ExtraOptions } from "./extra.js";`;
    const typeImports = `\nimport type { A } from "./a.js";\nimport { type B } from "./b.js";`;
    const exports = Array.from({ length: 16 }, (_, index) => `export const value${index} = ${index};`).join("\n");
    const fixtures = {
      "src/default-export.ts": "export default 1;",
      "src/import-fan-out.ts": imports + extraImport,
      "src/import-fan-out-at-limit.ts": `${imports}${typeImports}\nimport { second } from "./dep-0.js";`,
      "src/backend/app/composition/import-fan-out.ts": imports + extraImport,
      "src/value-exports.ts": exports,
      "src/run-types.ts": "export type Run = string;",
      "scripts/import-fan-out.ts": imports + extraImport,
      "docs/español/types.md": "",
      "tests/utils.test.ts": "",
      "scripts/BadName.ts": "export const goodName = 1;",
      "tests/focused.test.ts": `import { it } from "vitest"; it.only("focused", () => {});`,
      "tests/duplicate.test.ts": `import { it } from "vitest"; it("same", () => {}); it("same", () => {});`,
      "tests/perf/frontend/vite.config.ts": "export default {};",
      "tests/support/helpers/dashboard/smoke/gallery-teardown.ts": "export default () => {};",
      "src/long-factory.ts": `export function makeRun() {\n  return () => {\n${codeLine.repeat(47)}  };\n}`,
      "src/function-at-limit.ts": `export function runAll() {\n${ignoredLines}${codeLine.repeat(48)}}`,
      "src/long-component.tsx": `export function Component() {\n${codeLine.repeat(98)}  return <div />;\n}`,
      "src/component-at-limit.tsx": `export function Component() {\n${ignoredLines}${codeLine.repeat(97)}  return <div />;\n}`,
      "tests/depth.test.ts": "function f(flag: boolean) { if (flag) { if (flag) { if (flag) { if (flag) { run(); } } } } }",
      "src/depth-at-limit.ts": "function f(flag: boolean) { if (flag) { if (flag) { if (flag) { run(); } } } }",
      "src/deep-callbacks.ts": `run(() => ${nestedCallbacks});`,
      "src/callbacks-at-limit.ts": `${nestedCallbacks};`,
      "tests/complexity.test.ts": `function f(flag: boolean) { ${"if (flag) return true; ".repeat(15)}return false; }`,
      "src/complexity-at-limit.ts": `function f(flag: boolean) { ${"if (flag) return true; ".repeat(14)}return false; }`,
      "tests/params.test.ts": "export function f(a: number, b: number, c: number, d: number, e: number) {}",
      "electron/rest.ts": "export function f(a: number, ...tail: [number, number, number, number?]) {}",
      "scripts/rest.ts": "export function f(a: number, ...[b, c, d, e]: [number, number, number, number?]) {}",
      "src/inferred.ts": "export function f(...[a, , , , e]) {}",
      "tests/tail.ts": "export type Tail = [number, number, number, number?];",
      "tests/rest.ts": 'import type { Tail } from "./tail.js";\nexport function f(a: number, ...\n  args\n  : Tail) {}',
      "src/params-at-limit.ts": "export function f(a: number, b: number, c: number, d: number) {}",
      "tests/long-callback.test.ts": longTest,
      "tests/long-callback.test.tsx": longTest,
      "electron/clean.ts": "export const clean = true;",
      "fast-duo/BadName.ts": "export default 1;",
    };
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      copyFileSync(join(REPO_ROOT, SHAPE_LINT_CONFIG), join(root, SHAPE_LINT_CONFIG));
      for (const [file, source] of Object.entries(fixtures)) {
        const path = join(root, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, source);
      }
      assert.deepEqual(auditShapeBaseline(runShapeLint(root), {}), [
        "eslint/complexity: tests/complexity.test.ts has no baseline entry (found 1).",
        "eslint/max-depth: tests/depth.test.ts has no baseline entry (found 1).",
        "eslint/max-lines-per-function: src/long-component.tsx has no baseline entry (found 1).",
        "eslint/max-lines-per-function: src/long-factory.ts has no baseline entry (found 1).",
        "eslint/max-nested-callbacks: src/deep-callbacks.ts has no baseline entry (found 1).",
        "eslint/max-params: tests/params.test.ts has no baseline entry (found 1).",
        "import/max-dependencies: src/import-fan-out.ts has no baseline entry (found 1).",
        "import/no-default-export: src/default-export.ts has no baseline entry (found 1).",
        "shape/generic-file-name: docs/español/types.md has no baseline entry (found 1).",
        "shape/generic-file-name: tests/utils.test.ts has no baseline entry (found 1).",
        "shape/rest-tuple-params: electron/rest.ts#f has no baseline entry (found 1). Use an options object for more than four positional parameters.",
        "shape/rest-tuple-params: scripts/rest.ts#f has no baseline entry (found 1). Use an options object for more than four positional parameters.",
        "shape/rest-tuple-params: src/inferred.ts#f has no baseline entry (found 1). Use an options object for more than four positional parameters.",
        "shape/rest-tuple-params: tests/rest.ts#f has no baseline entry (found 1). Use an options object for more than four positional parameters.",
        "shape/value-exports: src/value-exports.ts has no baseline entry (found 1).",
        "unicorn/filename-case: scripts/BadName.ts has no baseline entry (found 1).",
        "vitest/no-focused-tests: tests/focused.test.ts has no baseline entry (found 1).",
        "vitest/no-identical-title: tests/duplicate.test.ts has no baseline entry (found 1).",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces the React shape rules only in the Dashboard", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-react-shape-"));
    const hooks = "useState(); ";
    const props = "a: string; b: string; c: string; d: string; e: string; f: string; g: string; h: string; i: string; j: string;";
    const view = (depth: number) => `${"<div>".repeat(depth)}<div />${"</div>".repeat(depth)}`;
    const fixtures = {
      "hook-budget.tsx": `export function Panel() { ${hooks.repeat(8)}React.useState(); return <div />; }`,
      "prop-contract.ts": `export interface PropContract { ${props} }`,
      "prop-budget.tsx": `import type { PropContract } from "./prop-contract.js";
        export const Panel = (props: PropContract & { k: string }) => <div />;`,
      "inherited-library-props.tsx": `import type { LibraryProps } from "fixture-lib";
        import type { PropContract } from "./prop-contract.js";
        type Props = PropContract & LibraryProps;
        export const Panel = (props: Props) => <div />;`,
      "jsx-depth.tsx": `export const Panel = () => ${view(7)};`,
      "nested-component.tsx": "export function Parent() { function Child() { return <div />; } return <Child />; }",
      "constant-export.tsx": "export const value = 1; export const Panel = () => <div />;",
      "at-limit.tsx": `export function Panel(props: { ${props} }) { ${hooks.repeat(8)}return ${view(6)}; }`,
      "other-functions.tsx": `function BuildCallback() { ${hooks.repeat(9)}return () => <div />; }
        export function Panel() { const callback = () => { ${hooks.repeat(9)} }; return <button onClick={callback} />; }`,
    };
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      copyFileSync(join(REPO_ROOT, SHAPE_LINT_CONFIG), join(root, SHAPE_LINT_CONFIG));
      const library = join(root, "node_modules", "fixture-lib");
      mkdirSync(library, { recursive: true });
      writeFileSync(join(library, "index.d.ts"), "export interface LibraryProps { libraryOnly: string }");
      for (const folder of ["src/dashboard", "src/dashboard-other", "scripts", "tests", "electron"]) {
        mkdirSync(join(root, folder), { recursive: true });
        for (const [file, source] of Object.entries(fixtures)) writeFileSync(join(root, folder, file), source);
      }
      assert.deepEqual(auditShapeBaseline(runShapeLint(root), {}), [
        "react/jsx-max-depth: src/dashboard/jsx-depth.tsx has no baseline entry (found 1).",
        "react/no-unstable-nested-components: src/dashboard/nested-component.tsx has no baseline entry (found 1).",
        "react/only-export-components: src/dashboard/constant-export.tsx has no baseline entry (found 1).",
        "shape/component-hooks: src/dashboard/hook-budget.tsx has no baseline entry (found 1).",
        "shape/component-props: src/dashboard/prop-budget.tsx has no baseline entry (found 1).",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires every frozen count to match and tells the author how to fix stale entries", () => {
    const baseline = { [RULE]: { [FILE]: 2 } };
    assert.deepEqual(auditShapeBaseline({ [RULE]: { [FILE]: 3 } }, baseline), [
      `${RULE}: ${FILE} count 3 exceeds its frozen count of 2.`,
    ]);
    assert.deepEqual(auditShapeBaseline({ [RULE]: { [FILE]: 1 } }, baseline), [
      `${RULE}: ${FILE} count 1 is below its frozen count of 2. Lower the baseline entry to 1.`,
    ]);
    assert.deepEqual(auditShapeBaseline({}, baseline), [
      `${RULE}: ${FILE} has no violations. Remove the baseline entry.`,
    ]);
    assert.deepEqual(auditShapeBaseline(baseline, baseline), []);
  });

  it.each([SHAPE_ARM_RULES.effectHooks, SHAPE_ARM_RULES.timerCalls])("names the fix when %s finds a new call", (rule) => {
    const [line] = auditShapeBaseline({ [rule]: { [FILE]: 1 } }, {});
    assert.match(line ?? "", /^shape\/[a-z-]+: src\/example\.ts has no baseline entry \(found 1\)\. Derive the value during render, move the .* behind the shared hook that owns it, or use the store's own timing/u);
    assert.match(auditShapeBaseline({ [rule]: { [FILE]: 2 } }, { [rule]: { [FILE]: 1 } })[0] ?? "", /exceeds its frozen count of 1\. Derive the value/u);
  });

  it("rejects an entry increase offset by another file shrinking", () => {
    const base = { [RULE]: { [FILE]: 2, [MOVED]: 2 } };
    const head = { [RULE]: { [FILE]: 3, [MOVED]: 1 } };
    assert.deepEqual(auditShapeRatchet(head, base, BASELINE_PATH), [
      `${RULE}: ${FILE} sets a baseline count of 3, above the development count of 2.`,
    ]);
  });

  it("permits lowering and equal-total moves but refuses a higher total for a rule", () => {
    const base = { [RULE]: { [FILE]: 2 }, "vitest/no-focused-tests": { [FILE]: 1 } };
    assert.deepEqual(auditShapeRatchet({ [RULE]: { [FILE]: 1 } }, base, BASELINE_PATH), []);
    assert.deepEqual(auditShapeRatchet({ [RULE]: { [MOVED]: 2 } }, base, BASELINE_PATH), []);
    assert.deepEqual(auditShapeRatchet({ [RULE]: { [MOVED]: 3 } }, base, BASELINE_PATH), [
      `${RULE} baseline (${BASELINE_PATH}): total 3 exceeds the development total of 2.`,
    ]);
    assert.deepEqual(auditShapeRatchet({ "unicorn/filename-case": { [MOVED]: 1 } }, base, BASELINE_PATH), [
      `unicorn/filename-case baseline (${BASELINE_PATH}): total 1 exceeds the development total of 0.`,
    ]);
  });
});
