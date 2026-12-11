import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { planRedOnBase } from "../../../scripts/test/red-on-base.js";
import { redOnBaseCases } from "../../support/fixtures/red-on-base-cases.js";

const roots: string[] = [];
const command = fileURLToPath(new URL("../../../scripts/test/red-on-base.ts", import.meta.url));
const changedFile = "tests/cases.test.ts";
const newFile = "tests/new.test.tsx";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "red-on-base-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  function write(file: string, source: string): void {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  function commit(): string {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c",
      "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "fixture");
    return git("rev-parse", "HEAD");
  }
  return { root, git, write, commit };
}

function runCommand(root: string, base: string, head: string) {
  return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), command, base, head], {
    cwd: root, encoding: "utf8",
  });
}

describe("red-on-base plan", () => {
  it("lists new and changed declarations and preserves parameterized titles", () => {
    const { root, write, commit } = fixture();
    write(changedFile, redOnBaseCases.before);
    const base = commit();
    write(changedFile, redOnBaseCases.after);
    write(newFile, redOnBaseCases.newCase);
    const head = commit();

    const expected = {
      run: [
        { file: changedFile, cases: ["changed", "variant %i", "added"] },
        { file: newFile, cases: ["new file"] },
      ],
      excluded: [],
    };
    expect(planRedOnBase(root, base, head)).toEqual(expected);
    const result = runCommand(root, base, head);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(expected);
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

  it("preserves dynamic titles in the command plan", () => {
    const { root, write, commit } = fixture();
    const base = commit();
    write(changedFile, redOnBaseCases.dynamic);
    write(newFile, redOnBaseCases.newCase);
    const head = commit();
    const result = runCommand(root, base, head);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      run: [
        { file: changedFile, cases: ["String(input)", "rejects ${problem} output"] },
        { file: newFile, cases: ["new file"] },
      ],
      excluded: [],
    });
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
