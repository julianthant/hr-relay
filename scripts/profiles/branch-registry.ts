import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { branchFolder, branchProfilePorts, BranchProfileSchema } from "../../src/models/config/define-runtime-isolation.js";

export class BranchProfileRefusedError extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(reason, options);
    this.name = "BranchProfileRefusedError";
  }
}

const RowSchema = z.strictObject({ id: z.uuid(), binding: BranchProfileSchema, removing: z.literal(true).optional() });
export type BranchRow = z.infer<typeof RowSchema>;
const RegistrySchema = z.strictObject({ schemaVersion: z.literal(1), profiles: z.array(RowSchema) })
  .refine(({ profiles }) => new Set(profiles.map(row => row.binding.folder)).size === profiles.length
    && new Set(profiles.map(row => row.binding.backendPort)).size === profiles.length
    && new Set(profiles.map(row => row.id)).size === profiles.length);

export function readRegistry(root: string): BranchRow[] {
  const path = join(root, "registry.json");
  try {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file === undefined) return [];
    if (!file.isFile() || file.nlink !== 1) throw new Error("unsafe registry file");
    return RegistrySchema.parse(JSON.parse(readFileSync(path, "utf8"))).profiles;
  } catch (cause) { throw new BranchProfileRefusedError("branch-registry-invalid", { cause }); }
}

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
