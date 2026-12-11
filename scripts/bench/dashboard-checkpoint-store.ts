import { basename, dirname } from "node:path";
import type { CheckpointMode } from "./dashboard-checkpoint-options.js";
import type { CheckpointTargets } from "./dashboard-checkpoint-screens.js";
import { readCheckpointTargets } from "./dashboard-checkpoint-targets.js";
import { prepareBenchProfile, withBenchProfileClone } from "./profile-clone.js";
import { nativeStatePath, withSeededStore } from "./seeded-store.js";
import type { SeededStoreSize } from "./seeded-store-options.js";
import { readSeededSignin, type SeededSignin } from "./seeded-store-signin.js";

export type CheckpointStore = Readonly<{
  workspace: string; profileId: string; targets: CheckpointTargets; retainClone: () => void; signin?: SeededSignin;
}>;

const keepNothing = () => undefined;

export async function openSeededStore(directory: string, size: SeededStoreSize): Promise<CheckpointStore> {
  const stateRoot = dirname(nativeStatePath(directory));
  const targets = await readCheckpointTargets(stateRoot, size);
  return { workspace: directory, profileId: basename(stateRoot), targets, retainClone: keepNothing, signin: readSeededSignin(directory) };
}

export function withCheckpointStore<T>(mode: Exclude<CheckpointMode, { kind: "compare" }>, use: (store: CheckpointStore) => Promise<T>): Promise<T> {
  if (mode.kind === "seeded") return withSeededStore(mode.size, async directory => await use(await openSeededStore(directory, mode.size)), { signin: true });
  return withBenchProfileClone(mode.profile, async (workspace, retainClone) => {
    const { stateRoot, activeProfileId } = await prepareBenchProfile(workspace);
    return await use({ workspace, profileId: activeProfileId, targets: await readCheckpointTargets(stateRoot), retainClone });
  });
}
