import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { branchFolder, branchProfilePorts } from "../../src/models/config/define-runtime-isolation.js";
import { BranchProfileRefusedError, RegistrySchema, RowSchema, type BranchRow } from "../../src/backend/app/config/branch-registry.js";

export function writeRegistry(root: string, profiles: BranchRow[]): void {
  const bytes = JSON.stringify(RegistrySchema.parse({ schemaVersion: 1, profiles }));
  const draft = join(root, `.registry-${randomUUID()}`);
  try {
    writeFileSync(draft, bytes, { mode: 0o600, flag: "wx", flush: true });
    renameSync(draft, join(root, "registry.json"));
  } finally { rmSync(draft, { force: true }); }
}

export function allocateBranch(branch: string, profiles: BranchRow[]): BranchRow {
  const folder = branchFolder(branch);
  const conflict = profiles.find(row => row.binding.folder === folder);
  if (conflict !== undefined) throw new BranchProfileRefusedError(`branch-folder-collision: ${branch} conflicts with ${conflict.binding.branch}`);
  const { first, last } = branchProfilePorts;
  const taken = new Set(profiles.map(row => row.binding.backendPort));
  for (let port: number = first; port + 3 <= last; port += 4) {
    if (!taken.has(port)) return RowSchema.parse({
      id: randomUUID(),
      binding: { branch, profile: "development", folder, backendPort: port, lockPort: port + 1, launcherLockPort: port + 2, frontendPort: port + 3 },
    });
  }
  throw new BranchProfileRefusedError(`branch-ports-exhausted: ${String(first)}-${String(last)}`);
}
