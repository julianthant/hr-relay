import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureFlatArchiveSource } from "../../../../src/backend/storage/maintenance/existing-data-backup-files.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

export function fixture() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "flat-archive-files-")));
  const stateRoot = join(workspace, ".tracker", "data"), installationId = randomUUID(), operationId = randomUUID();
  const control = join(workspace, ".tracker", "control");
  const database = join(stateRoot, "state.db"), report = join(workspace, "data", "reports", "report.csv");
  const protectedPath = join(stateRoot, "credentials", "protected.json");
  const browserPath = join(stateRoot, "browsers", "w1", "ucpath", "Default", "Preferences");
  for (const directory of [stateRoot, control, dirname(report), dirname(protectedPath), dirname(browserPath)]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(database, Buffer.from([0, 255, 7, 3]), { mode: 0o600 });
  writeFileSync(report, "status\nretained\n", { mode: 0o600 });
  writeFileSync(protectedPath, "opaque protected owner", { mode: 0o600 });
  writeFileSync(browserPath, '{"profile":{"name":"fixture"}}', { mode: 0o600 });
  writeFileSync(join(control, "installation.json"), canonicalJsonStringify({ schemaVersion: 1, installationId, workspace }), { mode: 0o600 });
  const root = join(control, "storage-backups", installationId);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const extraFiles = [
    [join(stateRoot, "credentials", "duo-webauthn.json"), "opaque Duo owner", 0o600],
    [join(stateRoot, "credentials", "chatgpt-account.json"), "opaque ChatGPT owner", 0o600],
    [join(dirname(browserPath), "Cookies"), "opaque browser owner", 0o600],
    [join(dirname(browserPath), "Login Data"), "opaque browser login owner", 0o600],
    [join(stateRoot, ".runtime-owner.json"), "runtime owner", 0o600],
    [join(stateRoot, "locks", "workers.lock"), "runtime lock", 0o600],
    [join(stateRoot, "artifacts", `${"a".repeat(64)}.artifact`), "opaque managed artifact", 0o644],
    [join(workspace, "data", "downloads", "document.pdf"), "opaque download", 0o644],
    [join(workspace, "data", "onboarding", "packet.pdf"), "opaque onboarding document", 0o644],
  ] as const;
  for (const [path, bytes, mode] of extraFiles) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { mode });
  }
  const originals = [database, report, protectedPath, browserPath, join(control, "installation.json"), ...extraFiles.map(([path]) => path)];
  const capture = () => captureFlatArchiveSource({ workspace, stateRoot, installationId, operationId });
  return { workspace, stateRoot, installationId, operationId, database, report, protectedPath, browserPath, originals, root, capture,
    close() { rmSync(workspace, { recursive: true }); } };
}
