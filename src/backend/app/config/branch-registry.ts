import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { BranchProfileSchema } from "../../../models/config/define-runtime-isolation.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../storage/configuration/duo-signing.js";

export class BranchProfileRefusedError extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(reason, options);
    this.name = "BranchProfileRefusedError";
  }
}

export const RowSchema = z.strictObject({ id: z.uuid(), binding: BranchProfileSchema, removing: z.literal(true).optional() });
export type BranchRow = z.infer<typeof RowSchema>;
export const RegistrySchema = z.strictObject({ schemaVersion: z.literal(1), profiles: z.array(RowSchema) })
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

const BranchLaunchSchema = RowSchema.extend({ binding: BranchProfileSchema.readonly(), workspace: z.string() }).readonly();
export type BranchLaunch = z.infer<typeof BranchLaunchSchema>;

export function findBranch(root: string, branch: string): BranchLaunch | undefined {
  const row = readRegistry(root).find(entry => entry.binding.branch === branch);
  if (row === undefined) return undefined;
  if (row.removing) throw new BranchProfileRefusedError("branch removing");
  const workspace = join(root, row.binding.folder);
  try {
    if (realpathSync(workspace) !== workspace || !lstatSync(workspace).isDirectory()) throw new Error("folder");
    const owner = join(workspace, ".relay-branch"), file = lstatSync(owner);
    const clone = lstatSync(join(workspace, DISPOSABLE_PROFILE_CLONE_MARKER));
    if (!file.isFile() || file.nlink !== 1 || readFileSync(owner, "utf8") !== JSON.stringify(row)
      || !clone.isFile() || clone.nlink !== 1 || clone.size !== 0) throw new Error("marker");
  } catch (cause) { throw new BranchProfileRefusedError("branch folder or marker invalid", { cause }); }
  return BranchLaunchSchema.parse({ ...row, workspace });
}

const LaunchSchema = z.strictObject({ id: z.uuid(), binding: z.strictObject(BranchProfileSchema.shape) });

export function registeredBranch(root: string, branch: string, raw: string | undefined): BranchLaunch {
  if (raw === undefined) throw new BranchProfileRefusedError("branch binding missing");
  let input: unknown;
  try { input = JSON.parse(raw); }
  catch (cause) { throw new BranchProfileRefusedError("branch binding invalid JSON", { cause }); }
  const launch = LaunchSchema.safeParse(input);
  if (!launch.success) throw new BranchProfileRefusedError(`branch binding invalid: ${launch.error.issues[0].path.join(".")}`);
  const row = findBranch(root, branch);
  if (row === undefined) throw new BranchProfileRefusedError("branch unregistered");
  if (launch.data.id !== row.id) throw new BranchProfileRefusedError("branch id mismatch");
  for (const field of BranchProfileSchema.keyof().options) {
    if (launch.data.binding[field] !== row.binding[field]) throw new BranchProfileRefusedError(`branch ${field} mismatch`);
  }
  return row;
}
