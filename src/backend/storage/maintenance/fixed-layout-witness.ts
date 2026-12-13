import { join } from "node:path";
import { requireStoreWitness } from "../admission/stopped-store-witness.js";
import { fileStatus, privateFileNumber } from "../file-identity.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { file, hash } from "./existing-data-backup-files.js";
import type { FixedLayoutActivation, FixedLayoutIntent, FixedLayoutRewrite } from "./fixed-layout.js";

export function bindLayoutDatabase(path: string) {
  const physical = fileStatus(path);
  return () => {
    const observed = fileStatus(path, true);
    if (observed === undefined || !observed.isFile() || observed.isSymbolicLink() || privateFileNumber(observed.nlink) !== 1
      || observed.dev !== physical.dev || observed.ino !== physical.ino || observed.mode !== physical.mode || observed.uid !== physical.uid) throw new Error("fixed-layout-database-changed");
  };
}

type WitnessRewrite = FixedLayoutRewrite & { tree: "data" | "control" };

function witnessFile(intent: FixedLayoutIntent, tree: WitnessRewrite["tree"], path: string): WitnessRewrite {
  const prior = intent[tree].find(entry => entry.path === path);
  if (prior?.kind !== "file") throw new Error("fixed-layout-entry-changed");
  const after = hash(file(join(intent.targetWorkspace, ".tracker", tree, path)).bytes);
  return { tree, path, before: prior.digest, after };
}

export function layoutWitnessRewrites(intent: FixedLayoutIntent, plan: FixedLayoutActivation): WitnessRewrite[] {
  const target = join(intent.targetWorkspace, ".tracker"), name = `stopped-store-${plan.profileId}`;
  const binding = { installationId: intent.installationId, profileId: plan.profileId };
  try {
    const witness = witnessFile(intent, "data", `machine/${name}.json`), pin = witnessFile(intent, "control", name + ".pin");
    const store = { control: join(target, "control"), stateRoot: join(target, "data"), binding };
    const image = requireStoreWitness(store, plan.authorityPath);
    if (image.generation === plan.preAuthorityGeneration) return [];
    if (image.generation === plan.preAuthorityGeneration + 1 && witness.before !== witness.after && pin.before !== pin.after) {
      return [witness, pin];
    }
  } catch (cause) {
    if (hasUnprovedSourceClosure(cause)) throw cause;
    throw new Error("fixed-layout-entry-changed", { cause });
  }
  throw new Error("fixed-layout-entry-changed");
}
