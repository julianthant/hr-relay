import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { expression, job as workflowJob } from "../../support/helpers/scripts/workflow-steps.js";

const workflow = readFileSync(new URL("../../../.github/workflows/development.yml", import.meta.url), "utf8");
const gate = workflow.split("\n  development:\n")[1];
assert.ok(gate, "Missing Development gate");
const mac = workflow.match(/^ {2}mac-package:\n([\s\S]+?)^ {2}mac-update-pair:\n/mu)?.[1];
assert.ok(mac, "Missing macOS package job");
const pair = workflow.match(/^ {2}mac-update-pair:\n([\s\S]+?)^ {2}development:\n/mu)?.[1];
assert.ok(pair, "Missing macOS update pair job");

it.each([
  { ref: "task/demo", value: "", checks: true, taskJobs: true, warn: false },
  { ref: "task/demo", value: "false", checks: true, taskJobs: true, warn: false },
  { ref: "task/demo", value: "TRUE", checks: true, taskJobs: true, warn: false },
  { ref: "task/demo", value: "true", checks: false, taskJobs: false, warn: true },
  { ref: "development", value: "true", checks: false, taskJobs: false, warn: false },
  { ref: "feasibility/demo", value: "true", checks: true, taskJobs: false, warn: false },
])("selects Development jobs for $ref with SKIP_TASK_CI=$value", ({ ref, value, checks, taskJobs, warn }) => {
  const selector = workflowJob(workflow, "task-switch");
  expect(selector).toContain("if: startsWith(github.ref_name, 'task/') && vars.SKIP_TASK_CI == 'true'");
  expect(selector).toContain("SKIP_TASK_CI: ${{ vars.SKIP_TASK_CI }}");
  expect(selector).toContain("skip: ${{ steps.select.outputs.skip }}");
  const script = selector.split("      - id: select\n")[1]?.match(/^ {8}run: (.+)$/mu)?.[1];
  assert.ok(script);
  const selected = ref.startsWith("task/") && value.toLowerCase() === "true";
  const result = spawnSync("bash", ["-ec", `GITHUB_OUTPUT=$(mktemp)
    trap 'rm -f "$GITHUB_OUTPUT"' EXIT
    ${script}
    cat "$GITHUB_OUTPUT"`], {
    encoding: "utf8", env: { ...process.env, SKIP_TASK_CI: value },
  });
  expect(result.status, result.stderr).toBe(0);
  const skip = selected && result.stdout === "skip=true\n" ? "true" : "";
  const needs = { "task-switch": { outputs: { skip } } };
  const enabled = (body: string) => {
    const condition = body.match(/^ {4,8}if: (.+)$/mu)?.[1];
    assert.ok(condition);
    return expression(condition, needs, { ref_name: ref });
  };
  for (const name of ["checks", "docs", "package-paths"]) {
    const body = workflowJob(workflow, name);
    expect(body).toContain("needs: task-switch");
    expect(enabled(body)).toBe(name === "checks" ? checks : taskJobs);
  }
  const required = workflowJob(workflow, "development");
  expect(enabled(required)).toBe(taskJobs || warn);
  const steps = required.split("\n      - ").slice(1).filter(enabled);
  if (warn) {
    expect(steps).toHaveLength(1);
    expect(steps[0]).toContain('run: echo "::warning::SKIP_TASK_CI=true');
  } else if (taskJobs) {
    expect(steps.map(step => step.split("\n")[0])).toEqual([
      "name: Require the docs check", "uses: actions/checkout@v7", "uses: actions/setup-node@v7",
      "run: npm ci", "name: Require every fast proof",
    ]);
    expect(steps[0]).toContain('run: test "$DOCS_RESULT" = success');
  }
});

it("selects the macOS package proof only for packaging paths on task pushes", () => {
  const paths = workflow.match(/^ {2}package-paths:\n([\s\S]+?)^ {2}mac-package:\n/mu)?.[1];
  assert.ok(paths, "Missing package path job");
  expect(paths).toContain("if: ${{ !cancelled() && startsWith(github.ref_name, 'task/') && needs.task-switch.outputs.skip != 'true' }}");
  expect(paths).toContain("base: development");
  expect(paths).toContain("changed: ${{ steps.filter.outputs.packaging }}");
  const filter = paths.match(/^ {12}packaging:\n((?: {14}- '[^'\n]+'\n)+)/mu)?.[1];
  assert.ok(filter, "Missing packaging filter");
  expect([...filter.matchAll(/- '([^']+)'/gu)].map(([, pattern]) => pattern)).toEqual([
    "electron/**", "scripts/build/**", "package.json", "package-lock.json", "tests/electron/**",
  ]);
  for (const job of [mac, pair]) {
    expect(job).toContain("needs: package-paths");
    expect(job).toContain("if: needs.package-paths.outputs.changed == 'true'");
  }
});

it("uploads one arm64 update pair built on a native macOS runner", () => {
  expect(pair).toContain("runs-on: macos-26\n");
  expect(pair).toContain("run: npm run app:package:mac:update-pair");
  expect(pair).toContain("name: mac-update-pair-arm64");
  expect(pair).toContain("path: dist/mac-update-pair/");
  expect(pair).toContain("if-no-files-found: error");
});

it("builds and verifies each package on a native macOS runner", () => {
  expect(mac).toContain("runs-on: ${{ matrix.runner }}");
  const runners = [...mac.matchAll(/^ {10}- arch: (\S+)\n {12}runner: (\S+)$/gmu)].map(([, arch, runner]) => [arch, runner]);
  expect(runners).toEqual([["arm64", "macos-26"], ["x64", "macos-26-intel"]]);
  expect(mac).toContain("PACKAGE_ARCH: ${{ matrix.arch }}");
  expect(mac).toContain('npm run app:package:mac -- "$PACKAGE_ARCH"');
  expect(mac).toContain('hdiutil verify "${package}.dmg"');
  expect(mac).toContain('node tests/electron/mac-package-proof.mjs "$proof_root/Relay.app" "$PACKAGE_ARCH"');
});

it.each(["failure", "cancelled", "skipped", "missing"])("rejects the red-on-base gate result %s", proof => {
  const script = gate.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)+)/mu)?.[1];
  assert.ok(script, "Missing Development proof command");
  const execution = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `node() { return 0; }\n${script}`], {
    env: { ...process.env, CHECKS_RESULT: "success", PACKAGE_PATHS_RESULT: "success", PACKAGE_CHANGED: "false",
      MAC_PACKAGE_RESULT: "skipped", MAC_UPDATE_PAIR_RESULT: "skipped",
      RESULTS: JSON.stringify(proof === "missing" ? {} : { "red-on-base": { result: proof } }) },
    encoding: "utf8",
  });
  expect(execution.error).toBeUndefined();
  expect(execution.status, execution.stderr).toBe(1);
});

it.each([
  { paths: "success", changed: "true", mac: "success", pair: "success", accepted: true },
  { paths: "success", changed: "false", mac: "skipped", pair: "skipped", accepted: true },
  { paths: "success", changed: "true", mac: "failure", pair: "success", accepted: false },
  { paths: "success", changed: "true", mac: "cancelled", pair: "success", accepted: false },
  { paths: "success", changed: "true", mac: "skipped", pair: "success", accepted: false },
  { paths: "success", changed: "true", mac: "", pair: "success", accepted: false },
  { paths: "success", changed: "true", mac: "success", pair: "failure", accepted: false },
  { paths: "success", changed: "true", mac: "success", pair: "skipped", accepted: false },
  { paths: "success", changed: "false", mac: "skipped", pair: "success", accepted: false },
  { paths: "success", changed: "false", mac: "success", pair: "skipped", accepted: false },
  { paths: "success", changed: "", mac: "skipped", pair: "skipped", accepted: false },
  { paths: "failure", changed: "false", mac: "skipped", pair: "skipped", accepted: false },
])("checks packaging path result $paths, filter $changed, macOS result $mac and pair result $pair", ({
  paths, changed, mac, pair, accepted,
}) => {
  expect(gate).toContain("PACKAGE_PATHS_RESULT: ${{ needs.package-paths.result }}");
  expect(gate).toContain("PACKAGE_CHANGED: ${{ needs.package-paths.outputs.changed }}");
  expect(gate).toContain("MAC_PACKAGE_RESULT: ${{ needs.mac-package.result }}");
  expect(gate).toContain("MAC_UPDATE_PAIR_RESULT: ${{ needs.mac-update-pair.result }}");
  const script = gate.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)+)/mu)?.[1];
  assert.ok(script, "Missing Development proof command");
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", `node() { return 0; }\n${script}`], {
    env: { ...process.env, CHECKS_RESULT: "success", RESULTS: '{"red-on-base":{"result":"success"}}',
      PACKAGE_PATHS_RESULT: paths, PACKAGE_CHANGED: changed, MAC_PACKAGE_RESULT: mac,
      MAC_UPDATE_PAIR_RESULT: pair },
    encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
});
