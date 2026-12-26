import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { npmCommand } from "./npm-command.ts";

const KEBAB = "[a-z0-9]+(?:-[a-z0-9]+)*";
const DEVELOPMENT_PREFIXES = ["feat", "fix", "chore", "ci", "docs", "refactor", "perf", "test", "deps", "revert"];
const TYPED_PREFIXES = [...DEVELOPMENT_PREFIXES, "hotfix", "spike"];
const CONVENTIONAL_AREA = /^(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test|wip)(?:\([^)]*\))?$/u;

interface Request {
  all: boolean;
  issue?: string;
  draft?: string;
  owned: string[];
  branch?: string;
  base?: string;
  title?: string;
  titleSet: boolean;
  closingLine: boolean;
  worktree?: string;
  originBranches: string[];
  originSet: boolean;
}

function report(name: string, reason: string): string {
  return `${name.replace(/[\r\n]+/gu, " ")}: ${reason}`;
}

function reject(line: string): never {
  process.stderr.write(`${line}\n`);
  process.exit(1);
}

function matches(pattern: string, value: string): boolean {
  return new RegExp(`^${pattern}$`, "u").test(value);
}

function gitText(args: readonly string[]): string {
  return execFileSync("git", [...args], { encoding: "utf8" }).trim();
}

function gitLines(args: readonly string[]): string[] {
  const text = gitText(args);
  return text === "" ? [] : text.split("\n");
}

function originBranchNames(): string[] {
  const names: string[] = [];
  for (const ref of gitLines(["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"])) {
    if (!ref.startsWith("origin/")) continue;
    const name = ref.slice("origin/".length);
    if (name !== "" && name !== "HEAD") names.push(name);
  }
  return names;
}

function localBranchNames(): string[] {
  return gitLines(["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
}

function linkedWorktreePaths(): string[] {
  return gitLines(["worktree", "list", "--porcelain"])
    .filter((line) => line.startsWith("worktree "))
    .slice(1)
    .map((line) => line.slice("worktree ".length));
}

function currentBranch(): string {
  const branch = gitText(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === "" || branch === "HEAD") return reject(report("HEAD", "detached HEAD is not an allowed branch name"));
  return branch;
}

function branchProblem(branch: string, origin: readonly string[]): string | undefined {
  if (branch === "main" || branch === "staging" || branch === "development") return undefined;
  if (matches("dependabot/.+", branch) && !branch.endsWith("/") && !/[\s]/u.test(branch)) return undefined;
  if (matches(`(?:design|landing)/${KEBAB}`, branch)) return undefined;
  if (matches(`(?:${TYPED_PREFIXES.join("|")})/${KEBAB}-${KEBAB}`, branch)) return undefined;
  if (matches(`task/${KEBAB}/${KEBAB}`, branch)) return undefined;
  const legacy = new RegExp(`^task/(${KEBAB})/([A-Za-z0-9][A-Za-z0-9._-]*)$`, "u").exec(branch);
  if (legacy && origin.includes(branch)) return undefined;
  return report(branch, `branch name is outside main, staging, development, dependabot/*, task/<kebab>/<kebab>, design/<kebab>, landing/<kebab>, and <prefix>/<kebab>-<kebab> for ${TYPED_PREFIXES.join(", ")}`);
}

export function developmentHeadProblem(branch: string): string | undefined {
  const prefix = branch.slice(0, Math.max(0, branch.indexOf("/")));
  if (branchProblem(branch, []) === undefined && ["dependabot", "task", "landing", ...DEVELOPMENT_PREFIXES].includes(prefix)) {
    return undefined;
  }
  return report(branch, `a development pull request head must be task/<kebab>/<kebab>, landing/<kebab>, dependabot/*, or <prefix>/<kebab>-<kebab> for ${DEVELOPMENT_PREFIXES.join(", ")}`);
}

function titleProblem(title: string): string | undefined {
  const shown = JSON.stringify(title);
  const match = /^(\S(?:.*\S)?): (\S(?:.*\S)?)$/u.exec(title);
  const area = match?.[1] ?? "";
  if (!match || CONVENTIONAL_AREA.test(area) || /[()]/u.test(area)) {
    return report(shown, "pull request title must be \"<Area>: <text>\"");
  }
  return undefined;
}

function worktreeFolder(path: string): string | undefined {
  const normalized = path.replaceAll("\\", "/");
  const marker = "/.worktrees/";
  const at = normalized.lastIndexOf(marker);
  const folder = at >= 0 ? normalized.slice(at + marker.length)
    : normalized.startsWith(".worktrees/") ? normalized.slice(".worktrees/".length) : undefined;
  if (folder === undefined || folder === "" || folder.includes("/")) return undefined;
  return folder;
}

function worktreeProblem(path: string): string | undefined {
  const folder = worktreeFolder(path);
  const dot = folder?.indexOf(".") ?? -1;
  const feature = folder === undefined ? "" : dot < 0 ? folder : folder.slice(0, dot);
  const lane = folder === undefined || dot < 0 ? undefined : folder.slice(dot + 1);
  if (folder !== undefined && matches(KEBAB, feature) && (lane === undefined || matches(KEBAB, lane))) return undefined;
  return report(path, "worktree folder must be .worktrees/<feature> or .worktrees/<feature>.<lane>");
}

function parse(argv: readonly string[]): Request {
  const request: Request = { owned: [], all: false, titleSet: false, closingLine: false, originBranches: [], originSet: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--all") {
      request.all = true;
      continue;
    }
    if (token === "--closing-line") {
      request.closingLine = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) reject(report(token, "names:check is missing a value"));
    index += 1;
    switch (token) {
      case "--issue":
        request.issue = value;
        break;
      case "--draft":
        request.draft = value;
        break;
      case "--owned":
        request.owned.push(value);
        break;
      case "--branch":
        request.branch = value;
        break;
      case "--base":
        request.base = value;
        break;
      case "--title":
        request.title = value;
        request.titleSet = true;
        break;
      case "--worktree":
        request.worktree = value;
        break;
      case "--origin-branch":
        request.originBranches.push(value);
        request.originSet = true;
        break;
      default:
        reject(report(token, "names:check does not recognize this argument"));
    }
  }
  return request;
}

function listOffPattern(extraOrigin: readonly string[]): string[] {
  const origin = [...new Set([...originBranchNames(), ...extraOrigin])];
  const lines: string[] = [];
  for (const branch of localBranchNames()) {
    const problem = branchProblem(branch, origin);
    if (problem) lines.push(problem);
  }
  for (const path of linkedWorktreePaths()) {
    const problem = worktreeProblem(path);
    if (problem) lines.push(problem);
  }
  return lines.sort((left, right) => left.localeCompare(right));
}

async function checkDeclarations(request: Request): Promise<void> {
  if (request.issue === undefined && request.draft === undefined && !request.owned.length) return;
  if (request.all || request.closingLine) reject("Use draft mode separately from --all and --closing-line");
  if (request.issue === undefined && !request.owned.length) return;
  const { draftProblems } = await import("./names-check-draft.ts");
  const problems = draftProblems(request);
  if (problems.length) reject(problems.map(problem => report("PR_BODY", problem)).join("\n"));
}

const DOCS_IMPACT_EXEMPT = new Set([
  "docs/reference/codebase-structure.md",
  "tests/architecture/tooling/helpers/module-interfaces.json",
  "tests/architecture/tooling/helpers/source-size-ceilings.json",
  "tests/architecture/tooling/helpers/shape-baseline.json",
  "docs/guard-inventory.json",
]);

export function isDocsImpactTrigger(path: string): boolean {
  return !DOCS_IMPACT_EXEMPT.has(path);
}

function checkDocsImpact(request: Request, body: string): void {
  if (request.closingLine && !/^Closes #[1-9][0-9]*[ \t]*\r?$/mu.test(body)) {
    reject(report("PR_BODY", 'pull request body must include "Closes #<issue>" on its own line'));
  }
  if (request.draft === undefined && !(request.base === "development" && request.branch?.startsWith("task/"))) return;
  const base = request.draft === undefined ? "HEAD^1" : request.base ?? "development";
  const script = fileURLToPath(new URL("./docs-existence.ts", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--draft", "-", base], {
    input: body, stdio: ["pipe", "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(1);
}

function prepareDraft() {
  const sparse = gitText(["config", "--bool", "--default", "false", "--get", "core.sparseCheckout"]) === "true";
  const current = gitText(["branch", "--show-current"]);
  const merge = sparse && !current;
  if (merge && !existsSync("node_modules/typescript")) {
    const { command, args } = npmCommand(["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
    execFileSync(command, args, { stdio: "inherit" });
  }
  return { current, merge };
}

async function checkObligations(branch: string | undefined, draft: string, { current, merge }: ReturnType<typeof prepareDraft>): Promise<void> {
  const shallow = gitText(["rev-parse", "--is-shallow-repository"]) === "true";
  if (!merge && branch && current !== branch) {
    reject(report(branch, "requested topic does not match the current checkout"));
  }
  const development = merge ? gitText(["rev-parse", "--verify", "HEAD^1"]) : "origin/development";
  const head = merge ? gitText(["rev-parse", "--verify", "HEAD^2"]) : "HEAD";
  if (merge && shallow) gitText(["fetch", "--no-tags", "--unshallow", "origin", development, head]);
  const base = gitText(["merge-base", development, head]);
  const { draftReview } = await import("./names-check-obligations.ts");
  const { problems, review } = draftReview((args, input) => execFileSync("git", args, { input, maxBuffer: 128 * 1024 * 1024 }), base, draft, head);
  if (review.length) process.stdout.write(`No-behaviour declarations for review\n${review.join("\n")}\n`);
  if (problems.length) reject(problems.join("\n"));
}

function checkBase(branch: string, base: string): void {
  if (base === "development") {
    const problem = developmentHeadProblem(branch);
    if (problem) reject(problem);
  } else if (branch.startsWith("landing/")) {
    reject(report(branch, "a landing pull request must target development"));
  } else if (base === "staging" && branch !== "main" && branch !== "development") {
    reject(report(branch, "a staging pull request head must be development or main"));
  }
}

function checkBranch(request: Request): void {
  if (request.branch === undefined && request.worktree !== undefined && request.base === undefined && !request.titleSet) return;
  const branch = request.branch ?? currentBranch();
  const origin = request.originSet || request.branch !== undefined ? request.originBranches : originBranchNames();
  const problem = branchProblem(branch, origin);
  if (problem) reject(problem);
  if (request.base !== undefined) checkBase(branch, request.base);
}

async function main(): Promise<void> {
  const request = parse(process.argv.slice(2));
  await checkDeclarations(request);
  if (request.all) {
    const lines = listOffPattern(request.originBranches);
    if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  checkBranch(request);
  if (request.titleSet) {
    const problem = titleProblem(request.title ?? "");
    if (problem) reject(problem);
  }
  if (request.closingLine || request.draft !== undefined) {
    const body = readFileSync(request.draft ?? 0, "utf8");
    const checkout = prepareDraft();
    checkDocsImpact(request, body);
    await checkObligations(request.branch, body, checkout);
  }
  if (request.worktree !== undefined) {
    const problem = worktreeProblem(request.worktree);
    if (problem) reject(problem);
  }
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry)) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : "names:check failed";
    reject(report("names:check", message.split("\n")[0] ?? "failed"));
  }
}
