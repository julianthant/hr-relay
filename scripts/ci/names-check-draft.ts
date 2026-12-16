import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { draftLines } from "./markdown-tree.ts";

interface DraftOptions {
  issue?: string;
  draft?: string;
  owned: string[];
}

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function changes(path: string, base: string, status: string): string[] {
  if (path !== "docs/guard-inventory.json" && !(path.startsWith("tests/architecture/") && path.endsWith(".json"))) {
    return [];
  }
  if (status === "A" || status === "D") return [path];
  const before: unknown = JSON.parse(git("show", `${base}:${path}`));
  const after: unknown = JSON.parse(git("show", `HEAD:${path}`));
  if (!isRecord(before) || !isRecord(after)) return [path];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter(key => !isDeepStrictEqual(before[key], after[key]))
    .map(key => `${path}#/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`);
}

function declarations(owned: string[]) {
  const base = git("merge-base", "origin/development", "HEAD").trim();
  const delta = git("diff", "--no-renames", "--name-status", "-z", base, "HEAD", "--").split("\0");
  const exclusions = owned.map(pattern => `:(exclude,glob)${pattern}`);
  const implied = new Set(git("diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--", ".", ...exclusions).split("\0"));
  const required = new Map<string, string>();
  for (let i = 0; i < delta.length - 1; i += 2) {
    const path = delta[i + 1];
    const lines = changes(path, base, delta[i]);
    if (!lines.length && (path.startsWith("tests/architecture/") || implied.has(path))) lines.push(path);
    for (const line of lines) required.set(line, path);
  }
  return { required, implied };
}

function hasReason(lines: string[], path: string, required: Map<string, string>): boolean {
  return lines.some((line, index) => {
    if (line !== path && required.get(line) !== path) return false;
    return /^Reason:[ \t]+\S/u.test((lines[index + 1] ?? "").replaceAll("\0", " "));
  });
}

export function draftProblems(options: DraftOptions): string[] {
  if (!options.issue || !/^[1-9]\d*$/u.test(options.issue)) return ["expected --issue <number>"];
  if (!options.draft) return ["expected --draft <path>"];
  const draft = draftLines(readFileSync(options.draft, "utf8"));
  const closing = draft.filter(line => line.plain && /^Closes #\d+[ \t]*$/u.test(line.raw)).map(line => line.raw.trimEnd());
  const lines = draft.map(line => line.visible.trim());
  const expected = `Closes #${options.issue}`;
  const problems = closing.length === 1 && closing[0] === expected ? [] : [`expected only ${expected}`];
  const { required, implied } = declarations(options.owned);
  const present = new Set(lines);
  const needsReason = new Set<string>();
  for (const [declaration, path] of required) {
    if (!present.has(declaration)) problems.push(`missing ${declaration}`);
    else if (implied.has(path)) needsReason.add(path);
  }
  for (const path of needsReason) {
    if (!hasReason(lines, path, required)) problems.push(`missing reason for ${path}`);
  }
  return problems;
}
