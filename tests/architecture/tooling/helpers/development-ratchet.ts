import { execFileSync } from "node:child_process";
import { developmentRatchetBase, REPO_ROOT } from "../../support/helpers/guard-files.js";

interface RatchetMessages {
  readonly entry: (key: string, count: number, previous: number) => string;
  readonly total: (count: number, previous: number) => string;
}

export function auditRatchet(
  head: Readonly<Record<string, number>>,
  base: Readonly<Record<string, number>>,
  messages: RatchetMessages,
): string[] {
  const violations: string[] = [];
  for (const [key, value] of Object.entries(head)) {
    const previous = base[key];
    if (previous !== undefined && value > previous) {
      violations.push(messages.entry(key, value, previous));
    }
  }
  const sum = (counts: Readonly<Record<string, number>>) => Object.values(counts).reduce((total, value) => total + value, 0);
  const headTotal = sum(head);
  const baseTotal = sum(base);
  if (headTotal > baseTotal) violations.push(messages.total(headTotal, baseTotal));
  return violations;
}

export function git(args: string[], input?: string): Buffer {
  return execFileSync("git", args, { cwd: REPO_ROOT, input, maxBuffer: 128 * 1024 * 1024 });
}

export function developmentRatchetTarget(): string {
  return git(["config", "--local", "--default", "development", "--get", "relay.sizeCeilingsBase"])
    .toString("utf8").trim();
}

export function readDevelopmentBaseline<T>(
  path: string,
  parse: (source: string) => T,
  measure: (commit: string) => T,
  readGit = git,
): T {
  const commit = developmentRatchetBase(readGit);
  if (readGit(["ls-tree", "--name-only", commit, "--", path]).length > 0) {
    return parse(readGit(["show", `${commit}:${path}`]).toString("utf8"));
  }
  // The introducing branch freezes violations measured on development.
  return measure(commit);
}
