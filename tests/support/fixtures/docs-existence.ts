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

export function backendRow(first: string, second: string): string {
  return [...BACKEND, `| ${first} | ${second} |`].join("\n");
}

export const passingMaps = [
  { label: "a description path under the row folder", text: backendRow("`app/`", "`config/launch-workspace.ts` checks paths.") },
  { label: "a sibling in the path column", text: backendRow("`runs/queries/explorer.ts` and `explorer-review-spec.ts`", "Catalog.") },
  { label: "a bare name owned elsewhere", text: backendRow("`app/`", "`upgrade.ts` runs the upgrade.") },
  { label: "a path under src/", text: backendRow("`app/`", "`models/dashboard/account.ts` holds schemas.") },
  { label: "braces and placeholders", text: "See `tests/support/compiled-process{,-setup}.ts` and `tests/support/fixtures/ui/<system>/`." },
  { label: "untracked outputs", text: "See `dist/backend/current/`, `.work/` and `config/test-data.local.json`." },
];

export const failingMaps = [
  { label: "a missing path column entry", text: backendRow("`app/missing.ts`", "Gone."), section: "Backend", path: "app/missing.ts" },
  { label: "a path column file that lives elsewhere", text: backendRow("`upgrade.ts`", "Moved."), section: "Backend", path: "upgrade.ts" },
  { label: "a description path outside the row folders", text: backendRow("`app/`", "`queries/explorer.ts` moved."), section: "Backend", path: "queries/explorer.ts" },
  { label: "a deleted bare name", text: backendRow("`app/`", "`gone.ts` is deleted."), section: "Backend", path: "gone.ts" },
  { label: "a prose path", text: "## Source tree\n\nSee `src/backend/gone.ts`.", section: "Source tree", path: "src/backend/gone.ts" },
];
