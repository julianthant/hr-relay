import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { z } from "zod";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git, readDevelopmentBaseline } from "./helpers/development-ratchet.js";
import { auditShapeBaseline, auditShapeRatchet, parseShapeBaseline } from "./helpers/shape-lint.js";

const CONFIG = "knip.json";
const BASELINE_PATH = "tests/architecture/tooling/helpers/dead-code-baseline.json";
const KNIP = fileURLToPath(new URL("../bin/knip.js", import.meta.resolve("knip")));
const CATEGORIES = [
  "dependencies", "devDependencies", "exports", "files", "nsExports", "nsTypes", "optionalPeerDependencies", "types",
] as const;

const findings = z.array(z.strictObject({
  name: z.string().min(1),
  namespace: z.string().optional(),
  kind: z.string().optional(),
  specifier: z.string().optional(),
  line: z.number().int().optional(),
  col: z.number().int().optional(),
  pos: z.number().int().optional(),
}));
const reportSchema = z.strictObject({
  issues: z.array(z.strictObject({
    file: z.string().min(1),
    owners: z.array(z.strictObject({ name: z.string() })).optional(),
    dependencies: findings,
    devDependencies: findings,
    exports: findings,
    files: findings,
    nsExports: findings,
    nsTypes: findings,
    optionalPeerDependencies: findings,
    types: findings,
  })),
});

function runKnip(cwd: string): ReturnType<typeof parseShapeBaseline> {
  const result = spawnSync(process.execPath, [KNIP, "--config", CONFIG, "--no-progress", "--reporter", "json"], {
    cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 25_000,
  });
  if (result.error) throw result.error;
  if ((result.status !== 0 && result.status !== 1) || result.stderr.trim() || !result.stdout.trim().startsWith("{")) {
    throw new Error(`Knip failed (${result.status ?? result.signal}): ${result.stderr || result.stdout}`);
  }
  const { issues } = reportSchema.parse(JSON.parse(result.stdout));
  if ((result.status === 0) !== (issues.length === 0)) {
    throw new Error(`Knip exit status ${result.status} disagrees with its JSON report.`);
  }
  return countIssues(issues);
}

function countIssues(issues: z.infer<typeof reportSchema>["issues"]) {
  const counts = new Map<string, Map<string, number>>();
  for (const { file, ...row } of issues) {
    for (const category of CATEGORIES) {
      if (row[category].length === 0) continue;
      const entries = counts.get(category) ?? new Map<string, number>();
      for (const { name } of row[category]) {
        const key = category === "dependencies" || category === "devDependencies" || category === "optionalPeerDependencies"
          ? `${file}: ${name}`
          : file;
        entries.set(key, (entries.get(key) ?? 0) + 1);
      }
      counts.set(category, entries);
    }
  }
  return Object.fromEntries([...counts].map(([category, entries]) => [category, Object.fromEntries(entries)]));
}

function measureDevelopment(commit: string): ReturnType<typeof runKnip> {
  const cwd = mkdtempSync(join(tmpdir(), "relay-development-dead-code-"));
  try {
    const archive = git(["archive", "--format=tar", commit]);
    execFileSync("tar", ["-xf", "-", "-C", cwd], { input: archive });
    copyFileSync(join(REPO_ROOT, CONFIG), join(cwd, CONFIG));

    const modules = join(REPO_ROOT, "node_modules");
    mkdirSync(join(cwd, "node_modules"));
    for (const entry of readdirSync(modules)) {
      if (entry.startsWith(".")) continue;
      symlinkSync(join(modules, entry), join(cwd, "node_modules", entry), "junction");
    }
    return runKnip(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("dead code", () => {
  it("checks the checkout against its frozen counts and the development ceiling", () => {
    const baseline = parseShapeBaseline(readFileSync(join(REPO_ROOT, BASELINE_PATH), "utf8"));
    const violations = auditShapeBaseline(runKnip(REPO_ROOT), baseline);
    if (developmentRatchetTarget() === "development") {
      const base = readDevelopmentBaseline(BASELINE_PATH, parseShapeBaseline, measureDevelopment);
      violations.push(...auditShapeRatchet(baseline, base, BASELINE_PATH));
    }
    assert.deepEqual(violations, [], violations.join("\n"));
  });

  it("rejects a new unused export, file and dependency and accepts their used counterparts", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-dead-code-"));
    const write = (file: string, content: string) => {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    try {
      copyFileSync(join(REPO_ROOT, CONFIG), join(root, CONFIG));
      mkdirSync(join(root, "node_modules"));
      symlinkSync(join(REPO_ROOT, "node_modules/zod"), join(root, "node_modules/zod"), "junction");
      write("package.json", JSON.stringify({ private: true, type: "module", dependencies: { zod: "*" } }));
      write("src/cli.ts", 'import { used } from "./reachable.js"; used();');
      write("src/reachable.ts", "export function used() {} export const unused = true;");
      write("src/unused.ts", "export const orphan = true;");
      write("fast-duo/unused.ts", "export const outOfScope = true;");
      assert.deepEqual(auditShapeBaseline(runKnip(root), {}), [
        "dependencies: package.json: zod has no baseline entry (found 1).",
        "exports: src/reachable.ts has no baseline entry (found 1).",
        "files: src/unused.ts has no baseline entry (found 1).",
      ]);

      write("src/cli.ts", [
        'import { z } from "zod";',
        'import { used, unused } from "./reachable.js";',
        'import { orphan } from "./unused.js";',
        "z.tuple([z.literal(unused), z.literal(orphan)]); used();",
      ].join("\n"));
      assert.deepEqual(auditShapeBaseline(runKnip(root), {}), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
