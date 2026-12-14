import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { git, initRepo } from "../../support/helpers/names-check-cases.js";

it("rejects missing combined failure enforcement from #2758 at 9830c17c77 and accepts the corrected draft", () => {
  const root = mkdtempSync(join(tmpdir(), "names-check-damage-"));
  const rule = "Combined failures can include a changed source or unproved closure, so cannot certify damage.";
  const source = "export const assessDamage = (error: Error) => !(error instanceof AggregateError);";
  const path = "src/authority.ts";
  const test = "tests/authority.test.ts";
  const draft = `Closes #2758\nObligation: ${path}:1 | ${rule} | test ${test} | `;
  const check = (input: string) => spawnSync(process.execPath, [
    resolve("scripts/ci/names-check.ts"), "--branch", "task/storage/damage", "--base", "development", "--closing-line",
  ], { cwd: root, encoding: "utf8", input });
  try {
    initRepo(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, path), `// ${rule}\n${source.replace("assessDamage", "certifyDamage")}`);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "base"]);
    git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    git(root, ["switch", "-qc", "task/storage/damage"]);
    writeFileSync(join(root, path), source);
    const unrelated = 'it("reads busy errors", () => { expect(assessDamage(busyError)).toBe(false); });';
    writeFileSync(join(root, test), unrelated);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "remove requirement"]);
    const missing = check(`${draft}rejects combined failures`);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`deleted obligation: ${rule}`);
    writeFileSync(join(root, test), unrelated.replace("reads busy errors", "rejects combined failures"));
    git(root, ["commit", "-qam", "rename busy case"]);
    expect(check(`${draft}rejects combined failures`).status).toBe(0);
    const corrected = 'it("rejects combined failures", () => { expect(assessDamage(new AggregateError([busyError, closureError]))).toBe(false); });';
    writeFileSync(join(root, test), `${unrelated}\n${corrected}`);
    git(root, ["commit", "-qam", "enforce combined failure rule"]);
    expect(check("Closes #2758").status).toBe(1);
    expect(check(draft).status).toBe(1);
    expect(check(`${draft}rejects combined failure`).status).toBe(1);
    expect(check(`${draft}rejects combined failures`).status).toBe(0);
    git(root, ["switch", "-q", "main"]);
    const mismatch = check("Closes #2758");
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain("task/storage/damage");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("checks topic citations across a shallow PR merge and refuses unavailable history", () => {
  const root = mkdtempSync(join(tmpdir(), "names-check-merge-"));
  const checkout = join(root, "checkout");
  const branch = "task/storage/damage";
  const rule = "Combined failures cannot certify damage.";
  const citation = `Closes #2758\nObligation: src/value.ts:1 | ${rule} | test tests/value.test.ts | rejects`;
  const check = (input: string) => spawnSync(process.execPath, [
    resolve("scripts/ci/names-check.ts"), "--branch", branch, "--base", "development", "--closing-line",
  ], { cwd: checkout, encoding: "utf8", input });
  try {
    initRepo(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "tests"));
    const path = join(root, "src/value.ts");
    const test = join(root, "tests/value.test.ts");
    const prefix = "setup();\nprepare();\nready();\n";
    writeFileSync(path, `// ${rule}\nvalue();\n`);
    writeFileSync(test, prefix);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "common base"]);
    git(root, ["switch", "-qc", branch]);
    writeFileSync(path, "value();\n");
    writeFileSync(test, prefix + 'it("rejects", () => { expect(certifyDamage(new AggregateError([a, b]))).toBe(false); });\n');
    git(root, ["commit", "-qam", "topic"]);
    git(root, ["switch", "-q", "main"]);
    writeFileSync(path, "value();\n");
    writeFileSync(test, `start();\n${prefix}`);
    git(root, ["commit", "-qam", "development independently removes rule and shifts test"]);
    git(root, ["merge", "-q", "--no-edit", branch]);
    git(root, ["clone", "-q", "--depth=2", "--sparse", pathToFileURL(root).href, checkout]);
    git(checkout, ["sparse-checkout", "disable"]);
    expect(check("Closes #2758").status).toBe(1);
    git(checkout, ["sparse-checkout", "init", "--cone"]);
    git(checkout, ["switch", "-q", "--detach"]);
    mkdirSync(join(checkout, "node_modules/typescript"), { recursive: true });
    expect(check(citation).status).toBe(0);
    expect(check("Closes #2758").stderr).toContain(`deleted obligation: ${rule}`);
    expect(check(citation.replace("rejects", "accepts")).status).toBe(1);
    git(checkout, ["checkout", "-q", "HEAD^2"]);
    git(checkout, ["remote", "remove", "origin"]);
    expect(check("Closes #2758").status).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("gives draft mode the same deleted-obligation verdict as the closing-line check", () => {
  const root = mkdtempSync(join(tmpdir(), "names-check-draft-obligation-"));
  const branch = "task/storage/damage";
  const rule = "Combined failures cannot certify damage.";
  const proof = `Obligation: src/value.ts:1 | ${rule} | test tests/value.test.ts | rejects combined failures`;
  const closing = (body: string) => spawnSync(process.execPath, [
    resolve("scripts/ci/names-check.ts"), "--branch", branch, "--base", "development", "--closing-line",
  ], { cwd: root, encoding: "utf8", input: body });
  const draft = (body: string) => {
    writeFileSync(join(root, "pr-body.md"), body);
    return spawnSync(process.execPath, [
      resolve("scripts/ci/names-check.ts"), "--draft", "pr-body.md", "--branch", branch, "--base", "development",
      "--title", "Storage: reject combined failures",
    ], { cwd: root, encoding: "utf8" });
  };
  try {
    initRepo(root);
    writeFileSync(join(root, ".gitignore"), "pr-body.md\n");
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "src/value.ts"), `// ${rule}\nexport const value = 1;\n`);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "base"]);
    git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    git(root, ["switch", "-qc", branch]);
    writeFileSync(join(root, "src/value.ts"), "export const value = 1;\n");
    writeFileSync(join(root, "tests/value.test.ts"),
      'it("rejects combined failures", () => { expect(certifyDamage(new AggregateError([a, b]))).toBe(false); });\n');
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "remove requirement and enforce it"]);
    const ci = closing("Closes #2758");
    const pre = draft("Closes #2758");
    expect(ci.status).toBe(1);
    expect(pre.status).toBe(1);
    expect(ci.stderr).toContain(`deleted obligation: ${rule}`);
    expect(pre.stderr).toBe(ci.stderr);
    expect(closing(`Closes #2758\n${proof}`).status).toBe(0);
    expect(draft(`Closes #2758\n${proof}`).status).toBe(0);
    expect(draft(`Closes #2758\n${proof.replace("rejects", "accepts")}`).stderr)
      .toBe(closing(`Closes #2758\n${proof.replace("rejects", "accepts")}`).stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
