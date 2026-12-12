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

export const nameCases: readonly NameCase[] = [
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

const frozen = { importer: "a", target: "one" };
const retained = { importer: "a", target: "two" };
const moduleRow = { folder: "stable", frozenImports: [retained] };
const ruling = { path: "example.test.ts", title: "case", line: "first" };

const folder = "src/backend/storage/admission";
const installation = `${folder}/installation.ts`;
const first = {
  folder, interfaces: [installation], private: [`${folder}/flat-worker-custody.ts`],
  privateImporters: [installation], frozenImports: [],
};
const second = { ...first, private: [`${folder}/installation/**`] };
const siblings = {
  path: "tests/architecture/tooling/helpers/module-interfaces.json",
  before: { modules: [first, second] },
};

export const inventoryChanges = [
  {
    ...siblings, label: "the first of two rows for one folder",
    after: { modules: [{ ...first, privateImporters: [] }, second] },
    changes: [`changed /modules ${folder} [1]`],
  },
  {
    ...siblings, label: "the second of two rows for one folder",
    after: { modules: [first, { ...second, privateImporters: [] }] },
    changes: [`changed /modules ${folder} [2]`],
  },
  {
    ...siblings, label: "a swap within a repeated folder",
    after: { modules: [second, first] },
    changes: [`changed /modules ${folder} [1]`, `changed /modules ${folder} [2]`],
  },
  {
    path: "tests/architecture/inventory.json",
    label: "unknown nested leaves and added, changed and removed rows",
    before: { rows: [{ name: "old" }, { name: "stable", limit: 1 }], policy: [{ nested: { limit: 1 } }] },
    after: { rows: [{ name: "new" }, { name: "stable", limit: 2 }], policy: [{ nested: { limit: 2 } }] },
    changes: ["removed /rows old", "added /rows new", "changed /rows stable", "changed /policy/0/nested/limit"],
  },
  {
    label: "a guard shadowed by a property",
    before: { guards: [{ name: "first", limit: 1 }], "guards first": true },
    after: { guards: [{ name: "first", limit: 2 }], "guards first": true },
    changes: ["changed /guards first"],
  },
  {
    label: "both the guard and its lookalike pointer",
    before: { guards: [{ name: "first", limit: 1 }], "guards first": true },
    after: { guards: [{ name: "first", limit: 2 }], "guards first": false },
    changes: ["changed /guards first", 'changed "/guards first"'],
  },
  { label: "a container replacement", before: { rows: [1] }, after: { rows: { "0": 1 } }, changes: ["changed /rows"] },
  {
    path: "tests/architecture/tooling/helpers/module-interfaces.json",
    label: "modules and nested frozen imports before unchanged siblings",
    before: { modules: [{ folder: "old" }, { ...moduleRow, frozenImports: [frozen, retained] }, { folder: "same" }, { folder: "same", private: [] }] },
    after: { modules: [moduleRow, { folder: "same" }, { folder: "same", private: [] }] },
    changes: ["removed /modules old", "removed /modules stable /frozenImports a one"],
  },
  {
    path: "tests/architecture/dashboard/fixtures/pending-wire-bindings.json",
    label: "a wire binding",
    before: { bindings: [{ binding: "old" }, { binding: "stable" }] },
    after: { bindings: [{ binding: "stable" }] },
    changes: ["removed /bindings old"],
  },
  {
    path: "tests/architecture/tooling/helpers/loosened-assertion-rulings.json",
    label: "an assertion ruling",
    before: [ruling, { ...ruling, line: "second" }],
    after: [{ ...ruling, line: "second" }],
    changes: ["removed example.test.ts case first"],
  },
];
