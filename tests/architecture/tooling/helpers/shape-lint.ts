import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import { REPO_ROOT } from "../../support/helpers/guard-files.js";
import { auditRatchet, git } from "./development-ratchet.js";
import {
  effectAndTimerFindings,
  failureDefaults,
  hasGenericFileName,
  isValueExportFile,
  reactComponentFindings,
  restTupleFindings,
  SHAPE_ARM_RULES,
  SHAPE_RULE_FIXES,
  type SourceFileCache,
  valueExportExcess,
} from "./shape-arms.js";

export const SHAPE_LINT_CONFIG = ".oxlintrc.shape.json";
const TYPED_REST_CANDIDATE = /\.\.\.\s*(?:\[|\{|\/|[^\s,;()[\].]+\s*[:/])/u;
const ROOTS = ["src", "scripts", "tests", "electron"];
const OXLINT = join(REPO_ROOT, "node_modules/oxlint/bin/oxlint");
const baselineSchema = z.record(z.string().min(1), z.record(z.string().min(1), z.number().int().positive()));
type Baseline = z.infer<typeof baselineSchema>;

const oxlintReport = z.object({
  number_of_files: z.number().int().positive(),
  number_of_rules: z.number().int().positive(),
  diagnostics: z.array(z.object({
    code: z.string().optional(),
    filename: z.string().min(1).optional(),
    message: z.string(),
  })),
});

export function parseShapeBaseline(source: string): Baseline {
  return baselineSchema.parse(JSON.parse(source));
}

function runOxlint(cwd: string): Baseline {
  const result = spawnSync(process.execPath, [OXLINT, "--config", SHAPE_LINT_CONFIG, "--format", "json", ...ROOTS], {
    cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if ((result.status !== 0 && result.status !== 1) || result.stderr.trim() || !result.stdout.trim().startsWith("{")) {
    throw new Error(`Shape Oxlint failed (${result.status ?? result.signal}): ${result.stderr || result.stdout}`);
  }
  const report = oxlintReport.parse(JSON.parse(result.stdout));
  if (result.status === 1 && report.diagnostics.length === 0) {
    throw new Error("Shape Oxlint failed without reporting a diagnostic.");
  }

  return countDiagnostics(report.diagnostics, cwd);
}

function countDiagnostics(diagnostics: z.infer<typeof oxlintReport>["diagnostics"], cwd: string): Baseline {
  const counts = new Map<string, Map<string, number>>();
  for (const { code, filename, message } of diagnostics) {
    const rule = code?.match(/^([\w-]+)\(([\w-]+)\)$/u);
    if (!rule || !filename) throw new Error(`Cannot audit Oxlint diagnostic in ${filename ?? cwd}: ${message}`);
    const key = `${rule[1]}/${rule[2]}`;
    const file = relative(cwd, resolve(cwd, filename)).replaceAll("\\", "/");
    const files = counts.get(key) ?? new Map<string, number>();
    files.set(file, (files.get(file) ?? 0) + 1);
    counts.set(key, files);
  }
  return Object.fromEntries(Array.from(counts, ([rule, files]) => [rule, Object.fromEntries(files)] as const));
}

function visibleShapeFiles(cwd: string): string[] {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd, encoding: "utf8" });
  return listed.split("\0").filter((file) => file !== "" && existsSync(join(cwd, file)));
}

export function runShapeLint(cwd: string, files = visibleShapeFiles(cwd)): Baseline {
  const measured = runOxlint(cwd);
  const restCandidates: string[] = [];
  const genericFileNames: Record<string, number> = {};
  const defaults: Record<string, number> = {};
  const valueExports: Record<string, number> = {};
  const sources: SourceFileCache = new Map();
  for (const file of files) {
    if (/^(src|tests|scripts|electron)\/.*\.[cm]?tsx?$/u.test(file) && TYPED_REST_CANDIDATE.test(readFileSync(join(cwd, file), "utf8"))) {
      restCandidates.push(file);
    }
    if (hasGenericFileName(file)) genericFileNames[file] = 1;
    if (/^scripts\/(bench|test)\/.*\.[cm]?[jt]sx?$/u.test(file)) {
      const count = failureDefaults(file, readFileSync(join(cwd, file), "utf8"));
      if (count > 0) defaults[file] = count;
    }
    if (!isValueExportFile(file)) continue;
    const excess = valueExportExcess(file, readFileSync(join(cwd, file), "utf8"));
    if (excess > 0) valueExports[file] = excess;
  }
  return {
    ...measured,
    [SHAPE_ARM_RULES.restTupleParams]: restTupleFindings(cwd, restCandidates, sources),
    ...reactComponentFindings(cwd, files, sources),
    ...effectAndTimerFindings(cwd, files, (path) => readFileSync(path, "utf8")),
    [SHAPE_ARM_RULES.failureDefault]: defaults,
    [SHAPE_ARM_RULES.genericFileName]: genericFileNames,
    [SHAPE_ARM_RULES.valueExports]: valueExports,
  };
}

export function measureDevelopmentShape(commit: string): Baseline {
  const cwd = mkdtempSync(join(tmpdir(), "relay-development-shape-"));
  try {
    const archive = git(["archive", "--format=tar", commit, "--", ...ROOTS]);
    execFileSync("tar", ["-xf", "-", "-C", cwd], { input: archive });
    copyFileSync(join(REPO_ROOT, SHAPE_LINT_CONFIG), join(cwd, SHAPE_LINT_CONFIG));
    symlinkSync(join(REPO_ROOT, "node_modules"), join(cwd, "node_modules"), "junction");
    const files = git(["ls-tree", "-r", "--name-only", "-z", commit]).toString("utf8").split("\0").filter(Boolean);
    return runShapeLint(cwd, files);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function auditShapeBaseline(measured: Baseline, baseline: Baseline): string[] {
  const violations: string[] = [];
  for (const [rule, files] of Object.entries(measured)) {
    const fix = SHAPE_RULE_FIXES[rule] ? ` ${SHAPE_RULE_FIXES[rule]}` : "";
    for (const [file, count] of Object.entries(files)) {
      const frozen = baseline[rule]?.[file];
      if (frozen === undefined) {
        violations.push(`${rule}: ${file} has no baseline entry (found ${count}).${fix}`);
      } else if (count > frozen) {
        violations.push(`${rule}: ${file} count ${count} exceeds its frozen count of ${frozen}.${fix}`);
      } else if (count < frozen) {
        violations.push(`${rule}: ${file} count ${count} is below its frozen count of ${frozen}. Lower the baseline entry to ${count}.`);
      }
    }
  }
  for (const [rule, files] of Object.entries(baseline)) {
    for (const file of Object.keys(files)) {
      if (measured[rule]?.[file] === undefined) {
        violations.push(`${rule}: ${file} has no violations. Remove the baseline entry.`);
      }
    }
  }
  return violations.sort();
}

export function auditShapeRatchet(head: Baseline, base: Baseline, path: string): string[] {
  return Object.entries(head).flatMap(([rule, counts]) => auditRatchet(counts, base[rule] ?? {}, {
    entry: (file, count, previous) => `${rule}: ${file} sets a baseline count of ${count}, above the development count of ${previous}.`,
    total: (count, previous) => `${rule} baseline (${path}): total ${count} exceeds the development total of ${previous}.`,
  }));
}
