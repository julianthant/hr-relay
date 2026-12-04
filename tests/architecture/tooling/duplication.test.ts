import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { runJscpd } from "jscpd";
import { it } from "vitest";
import { z } from "zod";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, git, readDevelopmentBaseline } from "./helpers/development-ratchet.js";
import { auditShapeBaseline, auditShapeRatchet, parseShapeBaseline } from "./helpers/shape-lint.js";

const CONFIG = ".jscpd.json";
const BASELINE = "tests/architecture/tooling/helpers/duplication-baseline.json";
const RULE = "duplicated-lines";
const positiveInteger = z.number().int().positive();
const offset = z.number().int().nonnegative();
const location = z.strictObject({ line: positiveInteger, column: offset, position: offset });
const fragment = z.strictObject({
  name: z.string().min(1),
  start: positiveInteger,
  end: positiveInteger,
  startLoc: location,
  endLoc: location,
}).refine(({ start, end }) => start <= end, "Clone ends before it starts");
const reportSchema = z.strictObject({
  statistics: z.unknown(),
  duplicates: z.array(z.strictObject({
    firstFile: fragment,
    secondFile: fragment,
    format: z.enum(["typescript", "tsx"]),
    fragment: z.string(),
    isNew: z.boolean(),
    kind: z.literal("exact"),
    lines: positiveInteger,
    tokens: positiveInteger,
  })),
});

function scan(root: string) {
  using output = mkdtempDisposableSync(join(tmpdir(), "relay-jscpd-report-"));
  const cwd = realpathSync(root);
  const result = runJscpd(["--config", CONFIG, "--absolute", "--no-colors", "--output", output.path], {
    cwd, encoding: "utf8", timeout: 20_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = reportSchema.parse(JSON.parse(readFileSync(join(output.path, "jscpd-report.json"), "utf8")));
  return report.duplicates.map(({ firstFile, secondFile }) => [firstFile, secondFile].map(({ name, start, end }) => {
    const file = relative(cwd, name).split(sep).join("/");
    assert.match(file, /^(?:src|scripts|tests|electron)\/.+\.tsx?$/u);
    return { file, start, end };
  }));
}

function duplicatedLines(clones: ReturnType<typeof scan>): ReturnType<typeof parseShapeBaseline> {
  const byFile = new Map<string, Set<number>>();
  for (const { file, start, end } of clones.flat()) {
    const lines = byFile.get(file) ?? new Set<number>();
    for (let line = start; line <= end; line += 1) lines.add(line);
    byFile.set(file, lines);
  }
  return { [RULE]: Object.fromEntries([...byFile].map(([file, lines]) => [file, lines.size])) };
}

function measureDevelopment(commit: string) {
  using checkout = mkdtempDisposableSync(join(tmpdir(), "relay-development-duplication-"));
  execFileSync("tar", ["-xf", "-", "-C", checkout.path], {
    input: git(["archive", "--format=tar", commit, "--", ".gitignore", "src", "scripts", "tests", "electron"]),
  });
  copyFileSync(join(REPO_ROOT, CONFIG), join(checkout.path, CONFIG));
  return duplicatedLines(scan(checkout.path));
}

it("checks duplicated lines against the checkout baseline and development ceiling", () => {
  const baseline = parseShapeBaseline(readFileSync(join(REPO_ROOT, BASELINE), "utf8"));
  const violations = auditShapeBaseline(duplicatedLines(scan(REPO_ROOT)), baseline);
  if (developmentRatchetTarget() === "development") {
    const base = readDevelopmentBaseline(BASELINE, parseShapeBaseline, measureDevelopment);
    violations.push(...auditShapeRatchet(baseline, base, BASELINE));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

it("reports both files when a 30-line function is pasted and accepts the uncopied tree", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "relay-duplication-fixture-"));
  const root = fixture.path;
  copyFileSync(join(REPO_ROOT, CONFIG), join(root, CONFIG));
  for (const directory of ["src", "scripts", "tests", "electron", "fast-duo"]) mkdirSync(join(root, directory));

  const source = [
    "export function foldNumbers(seed: number) {",
    "  let result = seed;",
    ...Array.from({ length: 26 }, (_, index) => `  result = Math.imul(result + ${index + 1}, ${index + 31});`),
    "  return result;",
    "}",
  ].join("\n");
  writeFileSync(join(root, "src/original.ts"), source);
  writeFileSync(join(root, "scripts/clean.ts"), "export const clean = true;\n");
  writeFileSync(join(root, "fast-duo/out-of-scope.ts"), source);
  writeFileSync(join(root, "electron/renderer.generated.ts"), source);
  assert.deepEqual(auditShapeBaseline(duplicatedLines(scan(root)), {}), []);

  writeFileSync(join(root, "tests/pasted.tsx"), source);
  assert.deepEqual(auditShapeBaseline(duplicatedLines(scan(root)), {}), [
    "duplicated-lines: src/original.ts has no baseline entry (found 30).",
    "duplicated-lines: tests/pasted.tsx has no baseline entry (found 30).",
  ]);
});
