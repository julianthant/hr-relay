import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

export function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" });
}

export function initRepo(root: string): void {
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "names-check@example.com"]);
  git(root, ["config", "user.name", "names-check"]);
  git(root, ["commit", "--allow-empty", "-q", "-m", "init"]);
}

export function metadataGitDir(): string {
  const root = mkdtempSync(join(tmpdir(), "metadata-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  initRepo(root);
  git(root, ["commit", "--allow-empty", "-qm", "task"]);
  return join(root, ".git");
}

export const MAP_PAGE = "docs/reference/codebase-structure.md";

const INDEX = [
  "| [Map](reference/codebase-structure.md) | The map. |",
  "| [Decisions](decisions/README.md#top) | Decisions. |",
].join("\n");

export const baseTexts: Record<string, string> = {
  "docs/README.md": INDEX,
  "docs/decisions/README.md": "| [Startup speed](dashboard-startup-speed.md) | Startup. |",
  [MAP_PAGE]: "# Codebase structure",
};

export const baseTracked: readonly string[] = [
  "docs/README.md",
  "docs/decisions/README.md",
  "docs/decisions/dashboard-startup-speed.md",
  MAP_PAGE,
  "src/backend/app/composition/runtime.ts",
  "src/backend/app/config/launch-workspace.ts",
  "src/backend/runs/queries/explorer.ts",
  "src/backend/runs/queries/explorer-review-spec.ts",
  "src/backend/storage/maintenance/upgrade.ts",
  "src/models/dashboard/account.ts",
  "tests/support/compiled-process-setup.ts",
  "tests/support/compiled-process.ts",
  "tests/support/fixtures/ui/ucpath/page.html",
];

export const scriptNames: readonly string[] = ["docs:check", "profile:staging", "test:unit"];

const BACKEND = ["### Backend", "", "Paths in this table are relative to `src/backend/`.", "", "| Path | Ownership |", "| --- | --- |"];

function backendRow(first: string, second: string): string {
  return [...BACKEND, `| ${first} | ${second} |`].join("\n");
}

export const passingMaps = [
  { label: "a description path under the row folder", text: backendRow("`app/`", "`config/launch-workspace.ts` checks paths.") },
  { label: "a sibling in the path column", text: backendRow("`runs/queries/explorer.ts` and `explorer-review-spec.ts`", "Catalog.") },
  { label: "a bare name owned elsewhere", text: backendRow("`app/`", "`upgrade.ts` runs the upgrade.") },
  { label: "a path under src/", text: backendRow("`app/`", "`models/dashboard/account.ts` holds schemas.") },
  { label: "braces and placeholders", text: "See `tests/support/compiled-process{,-setup}.ts` and `tests/support/fixtures/ui/<system>/`." },
  { label: "untracked outputs", text: "See `dist/backend/current/`, `.work/` and `config/example.local.json`." },
];

export const failingMaps = [
  { label: "a missing path column entry", text: backendRow("`app/missing.ts`", "Gone."), section: "Backend", path: "app/missing.ts" },
  { label: "a path column file that lives elsewhere", text: backendRow("`upgrade.ts`", "Moved."), section: "Backend", path: "upgrade.ts" },
  { label: "a description path outside the row folders", text: backendRow("`app/`", "`queries/explorer.ts` moved."), section: "Backend", path: "queries/explorer.ts" },
  { label: "a deleted bare name", text: backendRow("`app/`", "`gone.ts` is deleted."), section: "Backend", path: "gone.ts" },
  { label: "a prose path", text: "## Source tree\n\nSee `src/backend/gone.ts`.", section: "Source tree", path: "src/backend/gone.ts" },
];

export const upgrade = "src/backend/storage/sqlite/workbook-library-upgrade.ts";
export const stale = `\`${upgrade}\` keeps each run's workbook version in \`workbook_run_versions\` in migration 59.`;
export const corrected = `\`${upgrade}\` captures versions before migration 59 and stores them in migration 61.`;
export const linked = "docs/reference/storage.md";
export const linkedText = "[Upgrade](../../src/backend/storage/sqlite/workbook-library-upgrade.ts#carry) stores versions.";

export const compose = "src/backend/app/composition/dashboard/compose.ts";
export const dashboardMap = backendRow("`app/composition/dashboard/`", "`compose.ts` retains the public exports.");
const declaration = `Docs unaffected: ${MAP_PAGE} — `;
export const explanation = `${declaration}The dashboard exports stay unchanged.`;
export const discovery = "tests/architecture/tooling/helpers/runner-source-discovery.ts";
export const discoveryText = "`runner-source-discovery.ts` walks imports.";
export const discoveryMap = [
  "| `tests/architecture/tooling/helpers/` | `runner-source-discovery.ts` walks imports. |",
  "",
  "`helpers/runner-source-discovery.ts` checks the closure.",
].join("\n");
export const diagnosticsMap = backendRow("`logs/diagnostics/`", "Diagnostic capture and retention.");
export const rolloutSections = ["", "### Steps\n", "Paths relative to `src/`.\n"].map((context) => {
  const original = "Run `plan.ts` before import.\n";
  const current = `## Current rollout\n${context}`;
  const history = `## Historical rollout\n${context}${original}`;
  const inserted = "## Preparation\nCheck the import schedule.\n\n";
  const followUp = "Record the import outcome.\nSend the completion notice.\n";
  return {
    base: current + original + followUp,
    decorated: current.replace("Current rollout", "Current rollout ##") + original + followUp,
    renamed: current.replace("Current rollout", "Active deployment") + original + followUp,
    shifted: inserted + current.replace("Current rollout", "Active deployment") + original + followUp,
    inserted: inserted + current + original + followUp,
    unchanged: current + original + followUp + history,
    corrected: current + "Run `plan.ts` after import.\n" + followUp + history,
  };
});
export const planSections = [
  "## A", "Paths relative to `src/a/`.", "Run `plan.ts`.",
  "## B", "Paths relative to `src/b/`.", "Run `plan.ts`.",
].join("\n");
export const invalidDrafts = [
  { label: "a list fence", body: ["- ```", `  ${explanation}`, "  ```"].join("\n") },
  { label: "an ordered list fence", body: ["1. ~~~", `   ${explanation}`, "   ~~~"].join("\n") },
  { label: "a list pre block", body: ["- <pre>", `  ${explanation}`, "  </pre>"].join("\n") },
  { label: "a list marker after valid prose", body: `${explanation}\n- ${explanation}` },
  { label: "an inline comment", body: `<!-- ${explanation} -->` },
  { label: "a TODO", body: `${declaration}TODO add reason.` },
  { label: "an instruction", body: `${declaration}Insert your explanation here.` },
  { label: "preformatted HTML", body: ["<PRE class='example'>", explanation, "</PRE>"].join("\n") },
  { label: "an indented fence marker", body: ["```", "    ```", explanation, "```"].join("\n") },
  { label: "indented code", body: `    ${explanation}` },
  { label: "the diagnostic placeholder", body: `${declaration}<specific reason of at least three words>` },
  { label: "numbers alone", body: `${declaration}1 2 3` },
  { label: "a fenced example", body: ["```text", explanation, "```"].join("\n") },
  { label: "a tilde fence", body: ["~~~~", explanation, "~~~~"].join("\n") },
  { label: "an HTML comment", body: ["<!--", explanation, "-->"].join("\n") },
];
