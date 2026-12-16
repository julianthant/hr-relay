import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { developmentHeadProblem } from "./names-check.ts";

interface ChangedTest {
  readonly before: string;
  readonly after: string;
}

interface ScopeInput {
  readonly head: string;
  readonly labels: readonly string[];
  readonly changed: readonly string[];
  readonly tests: readonly ChangedTest[];
}

const assertion = /\b(?:expect|assert)\b/u;
const testFile = /^tests\/.*\.test\.tsx?$/u;

function assertionCounts(texts: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of texts.flatMap(text => text.split("\n")).map(text => text.trim())) {
    if (assertion.test(line)) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function onlyIn(left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>): string[] {
  return [...left].filter(([line, count]) => count > (right.get(line) ?? 0)).map(([line]) => line).sort();
}

function strays(changed: readonly string[], allowed: (path: string) => boolean): string {
  return changed.filter(path => !allowed(path)).map(path => JSON.stringify(path)).join(", ");
}

export function scopeProblems({ head, labels, changed, tests }: ScopeInput): string[] {
  const problem = developmentHeadProblem(head);
  if (problem) return [problem];
  const prefix = head.slice(0, Math.max(0, head.indexOf("/")));
  if (prefix === "ci") {
    return labels.includes("needs-human") ? [] : ["A ci/ pull request needs the needs-human label."];
  }
  if (prefix === "docs") {
    const outside = strays(changed, path => path.endsWith(".md") || path.startsWith("docs/"));
    return outside ? [`A docs/ pull request changes only Markdown and docs/ files: ${outside}`] : [];
  }
  if (prefix === "test") {
    const outside = strays(changed, path => !path.startsWith("src/"));
    return outside ? [`A test/ pull request leaves src/ unchanged: ${outside}`] : [];
  }
  if (prefix === "refactor") {
    const before = assertionCounts(tests.map(test => test.before));
    const after = assertionCounts(tests.map(test => test.after));
    return [
      ...onlyIn(before, after).map(line => `A refactor/ pull request keeps every test assertion; removed: ${line}`),
      ...onlyIn(after, before).map(line => `A refactor/ pull request keeps every test assertion; added: ${line}`),
    ];
  }
  return [];
}

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function readScope(base: string, head: string, labels: readonly string[]): ScopeInput {
  const rows = git("diff", "--no-renames", "--name-status", "-z", base, "HEAD", "--").split("\0");
  const changed: string[] = [];
  const tests: ChangedTest[] = [];
  for (let index = 0; index + 1 < rows.length; index += 2) {
    const status = rows[index];
    const path = rows[index + 1] ?? "";
    changed.push(path);
    if (head.startsWith("refactor/") && testFile.test(path)) {
      tests.push({
        before: status === "A" ? "" : git("show", `${base}:${path}`),
        after: status === "D" ? "" : git("show", `HEAD:${path}`),
      });
    }
  }
  return { head, labels, changed, tests };
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry)) {
  const [base, head, rawLabels] = process.argv.slice(2);
  if (!base || !/^[a-f0-9]{40}$/u.test(base)) throw new Error("PR_BASE_SHA must be a commit SHA.");
  if (!head) throw new Error("PR_HEAD_REF must be a branch name.");
  const parsed: unknown = JSON.parse(rawLabels ?? "null");
  if (!Array.isArray(parsed)) throw new Error("PR_LABELS must be an array of label names.");
  const labels = parsed.filter((label: unknown): label is string => typeof label === "string");
  if (labels.length !== parsed.length) throw new Error("PR_LABELS must be an array of label names.");
  const problems = scopeProblems(readScope(base, head, labels));
  if (problems.length > 0) {
    process.stderr.write(`${problems.join("\n")}\n`);
    process.exitCode = 1;
  }
}
