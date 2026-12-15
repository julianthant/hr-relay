import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../scripts/ci/names-check.ts", import.meta.url));

export interface NameCase {
  readonly label: string;
  readonly args: readonly string[];
  readonly ok: boolean;
  readonly offender: string;
}

const olderLane = ["--branch", "task/names-check-fixture/Old_Lane", "--origin-branch", "task/names-check-fixture/Old_Lane"] as const;

export const invalidLandingHeads = ["landing", "landing/", "landing//42", "landing/batch/42", "landing/-42", "landing/batch-", "landing/batch--42", "landing/Batch_42", "landings/batch-42", "Landing/batch-42"];

const batch = ["--branch", "landing/batch-42"];

export const nameCases: readonly NameCase[] = [
  { label: "accepts a Fleet batch branch", args: batch, ok: true, offender: "" },
  { label: "accepts a batch PR into development", args: [...batch, "--base", "development", "--title", "Landing: update storage and docs"], ok: true, offender: "" },
  { label: "rejects a missing batch title", args: [...batch, "--base", "development", "--title", ""], ok: false, offender: "pull request title" },
  ...["main", "staging", "other"].map(base => ({
    label: `rejects a batch into ${base}`, args: [...batch, "--base", base], ok: false, offender: "landing/batch-42",
  })),
  ...invalidLandingHeads.map(branch => ({
    label: `rejects invalid batch head ${branch}`, args: ["--branch", branch, "--base", "development"], ok: false, offender: branch,
  })),
  { label: "accepts main", args: ["--branch", "main"], ok: true, offender: "" },
  { label: "accepts development", args: ["--branch", "development"], ok: true, offender: "" },
  { label: "accepts staging", args: ["--branch", "staging"], ok: true, offender: "" },
  { label: "accepts dependabot/npm_and_yarn/lodash-4.17.21", args: ["--branch", "dependabot/npm_and_yarn/lodash-4.17.21"], ok: true, offender: "" },
  { label: "accepts task/workspace-conventions/name-check", args: ["--branch", "task/workspace-conventions/name-check"], ok: true, offender: "" },
  { label: "accepts fix/ci-names", args: ["--branch", "fix/ci-names"], ok: true, offender: "" },
  { label: "accepts fix/workspace-conventions-bad-name", args: ["--branch", "fix/workspace-conventions-bad-name"], ok: true, offender: "" },
  { label: "accepts design/dashboard-mock", args: ["--branch", "design/dashboard-mock"], ok: true, offender: "" },
  { label: "accepts an origin task branch with an older lane", args: olderLane, ok: true, offender: "" },
  { label: "rejects chore/docs", args: ["--branch", "chore/docs"], ok: false, offender: "chore/docs" },
  { label: "rejects follow-up/settings-parity", args: ["--branch", "follow-up/settings-parity"], ok: false, offender: "follow-up/settings-parity" },
  { label: "rejects check/names", args: ["--branch", "check/names"], ok: false, offender: "check/names" },
  { label: "rejects feature/workspace-conventions", args: ["--branch", "feature/workspace-conventions"], ok: false, offender: "feature/workspace-conventions" },
  { label: "rejects feature/Workspace", args: ["--branch", "feature/Workspace"], ok: false, offender: "feature/Workspace" },
  { label: "rejects feature/workspace_conventions", args: ["--branch", "feature/workspace_conventions"], ok: false, offender: "feature/workspace_conventions" },
  { label: "rejects task/workspace-conventions", args: ["--branch", "task/workspace-conventions"], ok: false, offender: "task/workspace-conventions" },
  { label: "rejects task/workspace-conventions/name-check/extra", args: ["--branch", "task/workspace-conventions/name-check/extra"], ok: false, offender: "task/workspace-conventions/name-check/extra" },
  { label: "rejects fix/ci", args: ["--branch", "fix/ci"], ok: false, offender: "fix/ci" },
  { label: "accepts hotfix/duo-window-crash", args: ["--branch", "hotfix/duo-window-crash"], ok: true, offender: "" },
  { label: "rejects hotfix/x", args: ["--branch", "hotfix/x"], ok: false, offender: "hotfix/x" },
  { label: "accepts feat/intake-bulk-upload", args: ["--branch", "feat/intake-bulk-upload"], ok: true, offender: "" },
  { label: "accepts ci/pr-prefixes", args: ["--branch", "ci/pr-prefixes"], ok: true, offender: "" },
  { label: "accepts docs/reference-links", args: ["--branch", "docs/reference-links"], ok: true, offender: "" },
  { label: "accepts refactor/storage-readers", args: ["--branch", "refactor/storage-readers"], ok: true, offender: "" },
  { label: "accepts perf/queue-day", args: ["--branch", "perf/queue-day"], ok: true, offender: "" },
  { label: "accepts test/storage-fixtures", args: ["--branch", "test/storage-fixtures"], ok: true, offender: "" },
  { label: "accepts deps/vitest-bump", args: ["--branch", "deps/vitest-bump"], ok: true, offender: "" },
  { label: "accepts revert/queue-day", args: ["--branch", "revert/queue-day"], ok: true, offender: "" },
  { label: "accepts spike/ocr-engine", args: ["--branch", "spike/ocr-engine"], ok: true, offender: "" },
  ...["feat/intake-bulk-upload", "ci/pr-prefixes", "docs/reference-links", "refactor/storage-readers", "perf/queue-day", "test/storage-fixtures", "deps/vitest-bump", "revert/queue-day"].map(branch => ({
    label: `accepts ${branch} into development`, args: ["--branch", branch, "--base", "development", "--title", "CI: check development"], ok: true, offender: "",
  })),
  { label: "rejects a development spike head", args: ["--branch", "spike/ocr-engine", "--base", "development", "--title", "OCR: try another engine"], ok: false, offender: "spike/ocr-engine" },
  { label: "rejects ci/prefixes", args: ["--branch", "ci/prefixes"], ok: false, offender: "ci/prefixes" },
  { label: "rejects scratch/workers-1", args: ["--branch", "scratch/workers-1"], ok: false, offender: "scratch/workers-1" },
  { label: "rejects scratch/1", args: ["--branch", "scratch/1"], ok: false, offender: "scratch/1" },
  { label: "rejects dependabot", args: ["--branch", "dependabot"], ok: false, offender: "dependabot" },
  { label: "rejects task/names-check-fixture/Old_Lane when it is not on origin", args: ["--branch", "task/names-check-fixture/Old_Lane"], ok: false, offender: "task/names-check-fixture/Old_Lane" },
  { label: "rejects task/NotKebab/Old_Lane even on origin", args: ["--branch", "task/NotKebab/Old_Lane", "--origin-branch", "task/NotKebab/Old_Lane"], ok: false, offender: "task/NotKebab/Old_Lane" },
  { label: "accepts a development task head and an area title", args: ["--branch", "task/workspace-conventions/name-check", "--base", "development", "--title", "Workspace conventions: check names"], ok: true, offender: "" },
  { label: "accepts a development chore head", args: ["--branch", "chore/remove-parity-suite", "--base", "development", "--title", "Tests: remove the parity suite"], ok: true, offender: "" },
  { label: "accepts a development fix head", args: ["--branch", "fix/ci-names", "--base", "development", "--title", "CI: reject a bad branch name"], ok: true, offender: "" },
  { label: "accepts a dependabot development head with an area title", args: ["--branch", "dependabot/npm_and_yarn/foo", "--base", "development", "--title", "Dependencies: bump foo"], ok: true, offender: "" },
  { label: "rejects a development hotfix head", args: ["--branch", "hotfix/duo-window-crash", "--base", "development", "--title", "Hotfix: close the Duo window crash"], ok: false, offender: "hotfix/duo-window-crash" },
  { label: "accepts a canonical task head into development", args: ["--branch", "task/workspace-conventions/name-check", "--base", "development", "--title", "Workspace: check task names"], ok: true, offender: "" },
  { label: "rejects a legacy task lane into development even when it exists on origin", args: [...olderLane, "--base", "development"], ok: false, offender: "task/names-check-fixture/Old_Lane" },
  { label: "accepts the CI cleanup task into development", args: ["--branch", "task/ci-environments/cleanup", "--base", "development", "--title", "CI: enforce workflow rules"], ok: true, offender: "" },
  { label: "accepts main into staging for the release sync", args: ["--branch", "main", "--base", "staging", "--title", "Release: Sync main into staging after v2026.11.22"], ok: true, offender: "" },
  { label: "accepts development into staging", args: ["--branch", "development", "--base", "staging", "--title", "CI: promote development"], ok: true, offender: "" },
  ...["cut/staging-cut", "feature/workspace-conventions", "fix/ci-names", "chore/remove-parity-suite", "dependabot/npm_and_yarn/foo", "staging", "hotfix/duo-window-crash", "task/workspace-conventions/name-check", "design/dashboard-mock"].map(branch => ({
    label: `rejects ${branch} into staging`, args: ["--branch", branch, "--base", "staging", "--title", "CI: promote development"], ok: false, offender: branch,
  })),
  ...["development", "main", "staging", "cut/staging-cut", "feature/workspace-conventions", "design/dashboard-mock"].map(branch => ({
    label: `rejects ${branch} into development`, args: ["--branch", branch, "--base", "development", "--title", "CI: check development"], ok: false, offender: branch,
  })),
  { label: "rejects a conventional dependabot development title", args: ["--branch", "dependabot/npm_and_yarn/foo", "--base", "development", "--title", "chore(deps): bump foo"], ok: false, offender: "chore(deps): bump foo" },
  { label: "rejects feat(ci): add names check", args: ["--branch", "task/workspace-conventions/name-check", "--title", "feat(ci): add names check"], ok: false, offender: "feat(ci): add names check" },
  { label: "rejects a title with an empty area", args: ["--branch", "task/workspace-conventions/name-check", "--title", ": add names check"], ok: false, offender: ": add names check" },
  { label: "rejects a title with no colon", args: ["--branch", "task/workspace-conventions/name-check", "--title", "add names check"], ok: false, offender: "add names check" },
  { label: "accepts .worktrees/workspace-conventions", args: ["--worktree", ".worktrees/workspace-conventions"], ok: true, offender: "" },
  { label: "accepts .worktrees/workspace-conventions.name-check", args: ["--worktree", ".worktrees/workspace-conventions.name-check"], ok: true, offender: "" },
  { label: "accepts an absolute .worktrees feature folder", args: ["--worktree", "/Users/example/repo/.worktrees/emergency-contact-served-switch"], ok: true, offender: "" },
  { label: "rejects .worktrees/Foo", args: ["--worktree", ".worktrees/Foo"], ok: false, offender: ".worktrees/Foo" },
  { label: "rejects .worktrees/workspace_conventions", args: ["--worktree", ".worktrees/workspace_conventions"], ok: false, offender: ".worktrees/workspace_conventions" },
  { label: "rejects .worktrees/foo.bar.baz", args: ["--worktree", ".worktrees/foo.bar.baz"], ok: false, offender: ".worktrees/foo.bar.baz" },
  { label: "rejects .worktrees/feature/lane", args: ["--worktree", ".worktrees/feature/lane"], ok: false, offender: ".worktrees/feature/lane" },
  { label: "rejects a worktree outside .worktrees", args: ["--worktree", "/private/tmp/g2"], ok: false, offender: "/private/tmp/g2" },
];

export function runNamesCheck(args: readonly string[], cwd?: string) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
}

export function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" });
}

export function initRepo(root: string): void {
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "names-check@example.com"]);
  git(root, ["config", "user.name", "names-check"]);
  git(root, ["commit", "--allow-empty", "-q", "-m", "init"]);
}

export const ceilings = "tests/architecture/tooling/helpers/source-size-ceilings.json";
export const explorer = "src/backend/runs/queries/explorer.ts";
export const draftArgs = ["--issue", "2706", "--draft", "pr-body.md", "--owned", "src/owned.ts", "--owned", ceilings];

export function commitFiles(root: string, files: Record<string, unknown>): void {
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof data === "string" ? data : JSON.stringify(data));
  }
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "fixture"]);
}

export function withTask(check: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "names-check-draft-"));
  try {
    initRepo(root);
    commitFiles(root, { [ceilings]: { files: { [explorer]: 735, "src/other.ts": 410 } } });
    git(root, ["branch", "task/dashboard-speed/list-page-cost"]);
    commitFiles(root, { "base-only.ts": "export {};" });
    git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    git(root, ["checkout", "-q", "task/dashboard-speed/list-page-cost"]);
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function draftResult(root: string, body: string, owned: string[] = []) {
  writeFileSync(join(root, "pr-body.md"), body);
  return runNamesCheck([...draftArgs, ...owned.flatMap(path => ["--owned", path])], root);
}

const vendor = { path: "src/vendor.ts", text: "// Vendor limit" };
const first = { name: "lint" };
const second = { name: "unit" };

export const inventoryChanges = [
  {
    label: "changed required names with unchanged guards",
    before: { guards: [first], rebuildRatchetActivation: { requiredGuardNames: ["lint"] } },
    after: { guards: [first], rebuildRatchetActivation: { requiredGuardNames: ["unit"] } },
    changes: ["#/rebuildRatchetActivation"],
  },
  {
    label: "a nested policy leaf",
    before: { policy: { limits: [1, 2] } },
    after: { policy: { limits: [1, 3] } },
    changes: ["#/policy"],
  },
  {
    label: "a reordered string array",
    before: { reviewOrder: ["lint", "unit"] },
    after: { reviewOrder: ["unit", "lint"] },
    changes: ["#/reviewOrder"],
  },
  {
    label: "a reordered array with incidental names",
    before: { reviewOrder: [first, second] },
    after: { reviewOrder: [second, first] },
    changes: ["#/reviewOrder"],
  },
  {
    label: "added and removed keys with unchanged siblings",
    before: { removed: null, stable: true },
    after: { added: null, stable: true },
    changes: ["#/removed", "#/added"],
  },
  {
    label: "a container replacement",
    before: { rows: [1] },
    after: { rows: { "0": 1 } },
    changes: ["#/rows"],
  },
  {
    label: "a guard and a similarly named top-level property",
    before: { guards: [first], "guards lint": true },
    after: { guards: [second], "guards lint": false },
    changes: ["#/guards", "#/guards lint"],
  },
  {
    path: "tests/architecture/tooling/helpers/kept-comments.json",
    label: "a root array losing a comment with trailing whitespace",
    before: [vendor, { ...vendor, text: vendor.text + " " }],
    after: [vendor],
    changes: [""],
  },
];
