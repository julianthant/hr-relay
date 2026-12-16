import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { planRedOnBase } from "../../../scripts/test/red-on-base.js";
import { expression, job, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";
import { redOnBaseCases } from "../../support/fixtures/red-on-base-cases.js";
const roots: string[] = [];
const command = fileURLToPath(new URL("../../../scripts/test/red-on-base.ts", import.meta.url));
const changedFile = "tests/cases.test.ts", newFile = "tests/new.test.ts", uncollectedFile = "tests/new.test.tsx";
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "red-on-base-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=development");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "commit.gpgsign", "false");
  function write(file: string, source: string): void {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  function commit(trailer?: string): string {
    git("add", ".");
    git("commit", "--quiet", "--allow-empty", "-m", "fixture",
      ...(trailer === undefined ? [] : ["--trailer", `Red-On-Base-Exception: ${trailer}`]));
    return git("rev-parse", "HEAD");
  }
  return { root, git, write, commit };
}
const runCommand = (root: string, ...args: string[]) =>
  spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), command, ...args], { cwd: root, encoding: "utf8" });
describe("red-on-base plan", () => {
  it.each([
    { source: redOnBaseCases.after, cases: ["changed", "variant %i", "added"] },
    { source: redOnBaseCases.dynamic, cases: ["String(input)", "rejects ${problem} output"] },
  ])("lists changed declarations and trailer coverage for $cases", ({ source, cases }) => {
    const { root, write, commit } = fixture();
    if (source === redOnBaseCases.after) write(changedFile, redOnBaseCases.before);
    const base = commit();
    write(changedFile, source);
    write(newFile, `import { writeFileSync } from "node:fs"; writeFileSync(".loaded", "yes");\n${redOnBaseCases.newCase}`);
    commit(JSON.stringify({ file: newFile, case: "new file", reason: "move" }));
    const head = commit(), expected = { run: [{ file: changedFile, cases }, { file: newFile, cases: ["new file"] }], excluded: [] };
    expect(planRedOnBase(root, base, head)).toEqual(expected);
    const result = runCommand(root, base, head);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(expected);
    const plan = runCommand(root, "--trailers", base, head);
    expect(plan.status, plan.stderr).toBe(0);
    expect(existsSync(join(root, ".loaded"))).toBe(false);
    expect(plan.stdout).toBe([
      ...cases.map(title => `"${changedFile}" · "${title}": needs red on base`),
      `"${newFile}" · "new file": trailer: move`, "",
    ].join("\n"));
  });
  it("reports the CI exclusion reason for each changed excluded file", () => {
    const { root, write, commit } = fixture();
    const base = commit();
    const excluded = [
      { file: "tests/backend/storage/maintenance/cancel-queued-runs.integration.test.ts", reason: "SERIAL_FILES" },
      { file: "tests/electron/main.integration.test.ts", reason: "NATIVE_FILES" },
      { file: "tests/scripts/profiles/seed-copy.integration.test.ts", reason: "SERIAL_STORAGE_FILES" },
    ];
    for (const { file } of excluded) write(file, redOnBaseCases.newCase);
    const head = commit();
    expect(planRedOnBase(root, base, head)).toEqual({ run: [], excluded });
  });
  it("omits deleted tests, unchanged renames, non-test changes and files with no case delta", () => {
    const { root, git, write, commit } = fixture();
    write("tests/delete.test.ts", redOnBaseCases.before);
    write("tests/rename.test.ts", redOnBaseCases.newCase);
    write(changedFile, redOnBaseCases.before);
    const base = commit();
    git("rm", "tests/delete.test.ts");
    git("mv", "tests/rename.test.ts", "tests/renamed test.test.ts");
    write("scripts/outside.test.ts", redOnBaseCases.newCase);
    write("tests/support/fixture.ts", redOnBaseCases.newCase);
    write(changedFile, `const helper = 1;\n${redOnBaseCases.before}`);
    const head = commit();
    expect(planRedOnBase(root, base, head)).toEqual({ run: [], excluded: [] });
  });
  it.each(["base", "head"])("reports the missing %s ref from the command", invalid => {
    const { root, commit } = fixture();
    const sha = commit();
    const result = runCommand(root, invalid === "base" ? "missing-base" : sha, invalid === "head" ? "missing-head" : sha);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("RedOnBaseRefError");
    expect(result.stderr).toContain(`missing-${invalid}`);
  });
  it("names the file with a syntax error from the command", () => {
    const { root, write, commit } = fixture();
    const base = commit();
    write(newFile, redOnBaseCases.malformed);
    const head = commit();
    const result = runCommand(root, base, head);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("RedOnBaseParseError");
    expect(result.stderr).toContain(newFile);
  });
});
const withMissingResult = (cases: string, sibling = "") => `import { existsSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest"; ${cases}
if (!existsSync(".collected")) it("covered", () => expect(1).toBe(2));
${sibling}
writeFileSync(".collected", "yes");`;
function workflowFixture(attempts = 0) {
  const repo = fixture();
  repo.write(".gitignore", "node_modules\n");
  repo.write("value.ts", "export const value = 1;\n");
  repo.write("vitest.config.ts", `import { defineConfig } from "vitest/config";
    export default defineConfig({ test: { projects: [{ extends: false, test: { name: "unit", retry: ${attempts}, repeats: ${attempts}, include: ["tests/**/*.test.ts"] } }] } });`);
  repo.write(changedFile, 'import { it } from "vitest"; it("unchanged", () => { process.exit(42); });');
  repo.git("update-ref", "refs/remotes/origin/development", repo.commit());
  repo.git("checkout", "-b", "task/fixture");
  symlinkSync(fileURLToPath(new URL("../../../node_modules", import.meta.url)), join(repo.root, "node_modules"));
  return repo;
}
function runProof(root: string) {
  const workflow = job(workflowSources.development, "red-on-base");
  const step = workflow.match(/^ {8}run: (node --import tsx scripts\/test\/red-on-base\.ts --prove "\$GITHUB_STEP_SUMMARY")$/mu)?.[1];
  if (!step) throw new Error("Missing red-on-base proof step");
  const summary = join(root, ".summary");
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", step.replace(
    "node --import tsx scripts/test/red-on-base.ts", '"$PROOF_NODE" --import "$PROOF_TSX" "$PROOF_COMMAND"',
  )], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PROOF_NODE: process.execPath, PROOF_TSX: import.meta.resolve("tsx"), PROOF_COMMAND: command,
      GITHUB_STEP_SUMMARY: summary },
  });
  return { annotations: result.stdout.split("\n").filter(line => line.startsWith("::error")), status: result.status, stderr: result.stderr, summary: readFileSync(summary, "utf8") };
}
function proveFile(source: string, file = newFile, repo = workflowFixture()) {
  repo.write(file, source);
  repo.commit();
  return runProof(repo.root);
}
describe("red-on-base workflow proof", () => {
  it("runs the red-on-base proof only on fast task pushes on Ubuntu", () => {
    const proof = job(workflowSources.development, "red-on-base");
    const condition = proof.match(/^ {4}if: (.+)$/mu)?.[1];
    assert.ok(condition);
    expect(proof).toContain("runs-on: ubuntu-latest");
    const taskPush = { ref_name: "task/ci/demo", event_name: "push" };
    expect(expression(condition, {}, taskPush, "fast")).toBe(true);
    for (const workflow of [workflowSources.staging, workflowSources.production]) {
      expect(workflow).not.toContain("red-on-base");
    }
    expect(expression(condition, {}, { ...taskPush, ref_name: "fix/demo" }, "fast")).toBe(false);
    expect(expression(condition, {}, { ...taskPush, event_name: "pull_request" }, "fast")).toBe(false);
    expect(expression(condition, {}, { ...taskPush, ref_name: "development" }, "fast")).toBe(false);
  });
  it.each([true, false])("grades the overlaid test against the base (passing=%s)", (pass) => {
    const repo = workflowFixture();
    repo.write("value.ts", "export const value = 2;\n");
    repo.write(changedFile, [
      'import { expect, it } from "vitest";',
      'import { value } from "../value.js";',
      `it("unchanged", () => { process.exit(42); }); it("regression", () => expect(value).toBe(${pass ? 1 : 2}));`,
    ].join("\n"));
    repo.commit();
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(pass ? 1 : 0);
    expect(result.summary).toContain(changedFile);
    expect(result.summary).toContain("regression");
    expect(result.summary).toContain(pass ? "passed" : "failed");
    expect(result.summary).not.toContain("unchanged");
  });
  it("annotates every refusal once, escapes commands and keeps the summary plain", () => {
    const repo = workflowFixture();
    const unmatched = "tests/row,1%25.test.tsx";
    repo.write(newFile, withMissingResult(['it("green%0A\\r\\n::warning::", () => expect(1).toBe(1));',
      'if (!existsSync(".collected")) it("missing", () => expect(1).toBe(2));',
    ].join("\n")));
    repo.write(unmatched, 'import { it } from "vitest"; it("tsx", () => {});');
    repo.commit(JSON.stringify({ file: newFile, case: "covered", reason: "move" }));
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Missing base result for");
    const prefix = `::error file=${newFile}::`;
    expect(result.annotations).toEqual([
      prefix + "green%250A%0D%0A::warning::: requires a failing base result, got passed",
      expect.stringMatching(/^::error file=tests\/new\.test\.ts::missing: Missing base result for .+/u),
      prefix + "missing: requires a failing base result, got pending",
      expect.stringMatching(/^::error file=tests\/new\.test\.ts::covered: Missing base result for .+/u),
      "::error file=tests/row%2C1%2525.test.tsx::cannot grade: not collected by any Vitest project",
    ]);
    expect(result.summary).toBe([
      "## Red-on-base proof", "", `Base: ${repo.git("rev-parse", "origin/development")}`, "", "~~~text",
      `"${newFile}" · "green%0A\\r\\n::warning::": passed`, `"${newFile}" · "missing": pending`,
      `"${newFile}" · "covered": pending; exception: "move"`,
      `"${unmatched}": not collected by any Vitest project`, "~~~", "",
    ].join("\n"));
  });
  it("rejects an unchanged failing sibling that inherits the missing case ID", () => {
    const repo = workflowFixture();
    const sibling = 'it("sibling", () => expect(1).toBe(2));';
    repo.write(newFile, sibling);
    repo.git("update-ref", "refs/remotes/origin/development", repo.commit());
    repo.write(newFile, withMissingResult("", sibling));
    repo.commit();
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(1);
    expect(result.summary).toContain('"covered": pending');
    expect(result.stderr).toContain("Missing base result for");
  });
  it("emits no errors for a red case and an excepted passing case", () => {
    const repo = workflowFixture();
    repo.write(newFile, withMissingResult('it("red", () => expect(1).toBe(2)); it("green", () => expect(1).toBe(1));'));
    repo.commit(JSON.stringify({ file: newFile, case: "covered", reason: "move" }));
    repo.commit(JSON.stringify({ file: newFile, case: "green", reason: "move" }));
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("Missing base result for");
    expect(result.annotations).toEqual([]);
  });
  it("matches a dynamic parameterized declaration and requires every row to fail", () => {
    const result = proveFile(`import { expect, it } from "vitest";
      const title = "a row %i";
      it.each([[1], [2]])(title, n => expect(n).toBe(1));`);
    expect(result.status, result.stderr).toBe(1);
    expect(result.summary).toContain('"title": passed, failed');
  });
  it("records a ticket-wide exception and reports excluded files", () => {
    const repo = workflowFixture();
    const excluded = "tests/electron/main.integration.test.ts";
    const test = 'import { expect, it } from "vitest"; it("already green", () => expect(1).toBe(1));';
    repo.write(newFile, test);
    repo.write(excluded, 'import { it } from "vitest"; it("excluded", () => process.exit(42));');
    repo.commit(JSON.stringify({ all: true, reason: "test-only move" }));
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(0);
    expect(result.summary).toContain("all cases: test-only move");
    const plan = runCommand(repo.root, "--trailers", "origin/development", "HEAD");
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).toBe(`"${newFile}" · "already green": trailer: all cases: test-only move\n`);
    expect(result.summary).toContain(`"${excluded}": excluded (NATIVE_FILES)`);
  });
  it("finds a case exception in a branch commit when HEAD is a development merge", () => {
    const repo = workflowFixture();
    repo.write(newFile, 'import { expect, it } from "vitest"; it("already green", () => expect(1).toBe(1));');
    repo.commit(JSON.stringify({ file: newFile, case: "already green", reason: "test-only move" }));
    repo.git("checkout", "development");
    const development = repo.commit();
    repo.git("update-ref", "refs/remotes/origin/development", development);
    repo.git("checkout", "task/fixture");
    repo.git("merge", "--no-edit", development);
    expect(repo.git("rev-parse", "HEAD^2")).toBe(development);
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(0);
    expect(result.summary).toContain(newFile);
    expect(result.summary).toContain("already green");
    expect(result.summary).toContain("test-only move");
  });
  it.each([
    { hook: "beforeEach", callback: "expect(1).toBe(1)" },
    { hook: "afterEach", callback: "expect(1).toBe(1)" },
    { hook: "afterEach", callback: "expect(1).toBe(2)" },
  ])("rejects a failing $hook with callback $callback and names the hook", ({ hook, callback }) => {
    const result = proveFile(`import { expect, it, beforeEach, afterEach } from "vitest";
      ${hook}(() => { throw new Error("hook failed"); });
      it("hooked", () => { ${callback}; });`);
    expect(result.status, result.stderr).toBe(1);
    expect(result.summary).toContain(`hook-failed (${hook})`);
  });
  function checkHook(phase: string, ran = phase !== "beforeEach", throws = true) {
    const option = ["retry", "repeats"].includes(phase);
    const repo = workflowFixture(Number(option));
    const marker = join(repo.root, ".ran");
    const hook = ["beforeEach", "afterAll"].includes(phase) ? phase + "(fail)" : phase;
    const [args, value] = phase === "fixture" ? ["{ item }", "item"] : ["", '"ran"'];
    const accepted = option || (ran && ["callback", "fixture"].includes(phase));
    const result = proveFile(`import { describe, test as base, beforeEach, afterAll, aroundEach, onTestFinished } from "vitest";
      import { appendFileSync } from "node:fs";
      describe("nested", () => {
        const fail = () => { throw new Error("broken hook"); };
        const it = ${args ? `base.extend({ item: async ({}, use) => { if (!${ran}) fail(); await use("ran"); } })` : "base"};
        ${hook.includes("(") ? hook : ""};
        it("proof", ${option ? `{ ${phase}: 1 },` : ""} (${args}) => {
          appendFileSync(${JSON.stringify(marker)}, ${value}); if (${throws}) throw new Error("callback red");
        });
      });`, newFile, repo);
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe(ran ? "ran" : "");
    expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
    const failure = hook === phase ? "ambiguous" : `ambiguous: hook-failed (${phase})`;
    expect(result.summary).toContain(accepted ? '"proof": failed' : failure);
  }
  it.each([
    ["beforeEach(() => fail)", true, false],
    ["beforeEach(() => fail)", true, true],
    ["beforeEach(() => { onTestFinished(fail); })", true, false],
    ["beforeEach(() => { onTestFinished(fail); })", true, true],
    ["aroundEach(fail)", false, false],
    ["aroundEach(async run => { await run(); fail(); })", true, false],
  ] as const)("refuses %s (ran=%s, throws=%s)", checkHook);
  it.each(["beforeEach", "callback"])("#2777 7c32fb9c38 grades only the callback (%s)", phase => checkHook(phase));
  it.each(["retry", "repeats"])("runs a throwing callback once despite %s", phase => checkHook(phase));
  it("rejects failed fixture setup before handler entry", () => checkHook("fixture", false));
  it("accepts a throwing handler after fixture use", () => checkHook("fixture", true));
  it("rejects a nested afterAll failure alongside a red callback", () => checkHook("afterAll"));
  it("counts a file that cannot import on the base as red with collect-failed", () => {
    const result = proveFile(`import { expect, it } from "vitest";
      import { missing } from "../missing-module.js";
      it("needs new code", () => expect(missing).toBe(1));`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.summary).toContain('"needs new code": collect-failed:');
    expect(result.summary).toContain("missing-module");
  });
  it("fails the job for a planned skipped case and names the reason", () => {
    const result = proveFile('import { expect, it } from "vitest"; it.skip("parked", () => expect(1).toBe(2));');
    expect(result.status, result.stderr).toBe(1);
    expect(result.summary).toContain('"parked": skipped');
  });
  it("fails a changed test file that no Vitest project collects and names the reason", () => {
    const result = proveFile('import { expect, it } from "vitest"; it("tsx case", () => expect(1).toBe(2));', uncollectedFile);
    expect(result.status, result.stderr).toBe(1);
    expect(result.summary).toContain(`"${uncollectedFile}": not collected by any Vitest project`);
    expect(result.summary).not.toContain("collect-failed");
  });
  it("annotates an uncollected path when another file raises an unhandled error", () => {
    const repo = workflowFixture();
    repo.write(uncollectedFile, "export const helper = 1;");
    repo.write(newFile, `import { it } from "vitest";
it("red", async () => {
  void Promise.reject(new Error("unhandled fixture error"));
  await new Promise(resolve => setImmediate(resolve));
  throw new Error("expected failure");
});`);
    repo.commit();
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Vitest reported unhandled errors during red-on-base");
    expect(result.stderr).toContain("Error: unhandled during red-on-base in tests/new.test.ts");
    expect(result.annotations).toEqual([`::error file=${uncollectedFile}::cannot grade: not collected by any Vitest project`]);
    expect(result.summary).toContain('"red": failed');
    expect(result.summary).not.toContain(uncollectedFile);
  });
  it("fails an edited uncollected test file whose case declarations are unchanged", () => {
    const repo = workflowFixture();
    const source = 'import { expect, it } from "vitest"; it("tsx case", () => expect(1).toBe(1));';
    repo.write(uncollectedFile, source);
    repo.git("update-ref", "refs/remotes/origin/development", repo.commit());
    repo.write(uncollectedFile, `const helper = 1;\n${source}`);
    repo.commit();
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(1);
    expect(result.summary).toContain(`"${uncollectedFile}": not collected by any Vitest project`);
  });
  it("grades a case in a dot-prefixed directory", () => {
    const result = proveFile('import { expect, it } from "vitest"; it("dot case", () => expect(1).toBe(2));', "tests/.hidden/dot.test.ts");
    expect(result.status, result.stderr).toBe(0);
    expect(result.summary).toContain('"dot case": failed');
  });
  it("never loads an unchanged file that shares the planned path as a prefix", () => {
    const repo = workflowFixture();
    const marker = join(repo.root, ".sibling-loaded");
    repo.write(`${newFile}.extra.test.ts`, [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(marker)}, "loaded");`,
    ].join("\n"));
    repo.git("update-ref", "refs/remotes/origin/development", repo.commit());
    repo.write(newFile, 'import { expect, it } from "vitest"; it("planned", () => expect(1).toBe(2));');
    repo.commit();
    const result = runProof(repo.root);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
  it("succeeds with an empty plan", () => {
    const result = runProof(workflowFixture().root);
    expect(result.status, result.stderr).toBe(0);
    expect(result.summary).toContain("No runnable cases");
  });
  it.each([
    { trailer: '{"all":true,"reason":123}', error: "Malformed" },
    { trailer: "", error: "Malformed" },
    { trailer: '{"file":"tests/typo.test.ts","case":"typo","reason":"move"}', error: "matches no listed case" },
  ])("rejects an invalid or stale trailer with $error", ({ trailer, error }) => {
    const repo = workflowFixture();
    const sha = repo.commit(trailer);
    const result = runProof(repo.root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
    expect(result.stderr).toContain(sha);
    expect(result.annotations).toHaveLength(1);
    expect(result.annotations[0]).toContain(error === "Malformed"
      ? "::error file=scripts/test/red-on-base-proof.ts::Red-On-Base-Exception: Malformed"
      : "::error file=tests/typo.test.ts::typo: Exception");
    expect(result.annotations[0]).toContain(sha);
    const plan = runCommand(repo.root, "--trailers", "origin/development", sha);
    expect(plan.status).toBe(1);
    expect(plan.stdout).toBe(result.annotations[0] + "\n");
  });
});
