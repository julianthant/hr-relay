export const upgrade = "src/backend/storage/sqlite/workbook-library-upgrade.ts";
export const stale = `\`${upgrade}\` keeps each run's workbook version in \`workbook_run_versions\` in migration 59.`;
export const corrected = `\`${upgrade}\` captures versions before migration 59 and stores them in migration 61.`;
export const linked = "docs/reference/storage.md";
export const linkedText = "[Upgrade](../../src/backend/storage/sqlite/workbook-library-upgrade.ts#carry) stores versions.";
