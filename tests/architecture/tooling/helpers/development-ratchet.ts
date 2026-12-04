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
  parse: (source: string, commit: string) => T,
  measure: (commit: string) => T,
  readGit = git,
): T {
  const commit = developmentRatchetBase(readGit);
  if (readGit(["ls-tree", "--name-only", commit, "--", path]).length > 0) {
    return parse(readGit(["show", `${commit}:${path}`]).toString("utf8"), commit);
  }
  // The introducing branch freezes violations measured on development.
  return measure(commit);
}

export function* trackedTypeScriptSourcesAt(commit: string, roots: readonly string[], readGit: typeof git): Generator<[string, string]> {
  const entries = readGit(["ls-tree", "-rz", commit, "--", ...roots]).toString("utf8").split("\0");
  const blobs = entries.flatMap(entry => {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    return entry.startsWith("100") && /\.tsx?$/u.test(path) ? [{ path, oid: entry.slice(12, tab) }] : [];
  });
  const data = readGit(["cat-file", "--batch"], blobs.map(({ oid }) => `${oid}\n`).join(""));
  let offset = 0;
  for (const { path, oid } of blobs) {
    const newline = data.indexOf(10, offset);
    const header = data.toString("utf8", offset, newline).match(/^(\S+) blob (\d+)$/u);
    const end = newline + 1 + Number(header?.[2]);
    if (header?.[1] !== oid || data[end] !== 10) throw new Error(`Cannot read ${path} from ${commit}`);
    yield [path, data.toString("utf8", newline + 1, end)];
    offset = end + 1;
  }
}
