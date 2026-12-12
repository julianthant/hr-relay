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

export async function openSeededStore(directory: string, size: SeededStoreSize, retainClone: () => void, logPush = false): Promise<CheckpointStore> {
  const stateRoot = dirname(nativeStatePath(directory));
  const targets = await readCheckpointTargets(stateRoot, { ...size, logPush });
  return { workspace: directory, profileId: basename(stateRoot), targets, retainClone, signin: readSeededSignin(directory) };
}

export function withCheckpointStore<T>(mode: Exclude<CheckpointMode, { kind: "compare" }>, use: (store: CheckpointStore) => Promise<T>, observe?: (workspace: string) => () => void, logPush = false): Promise<T> {
  if (mode.kind === "seeded") return withSeededStore(mode.size, async (directory, retain) => await use(await openSeededStore(directory, mode.size, retain, logPush)), { signin: true, logPush });
  return withBenchProfileClone(mode.profile, async (workspace, retainClone) => {
    const { stateRoot, activeProfileId } = await prepareBenchProfile(workspace, observe?.(workspace));
    return await use({ workspace, profileId: activeProfileId, targets: await readCheckpointTargets(stateRoot), retainClone });
  });
}
