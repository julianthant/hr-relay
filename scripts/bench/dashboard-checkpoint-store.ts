import { basename, dirname } from "node:path";
import type { CheckpointMode } from "./dashboard-checkpoint-options.js";
import type { CheckpointTargets } from "./dashboard-checkpoint-screens.js";
import { readCheckpointTargets } from "./dashboard-checkpoint-targets.js";
import { prepareBenchProfile, withBenchProfileClone, type UpgradeObserver } from "./profile-clone.js";
import { nativeStatePath, withSeededStore } from "./seeded-store.js";
import type { SeededStoreSize } from "./seeded-store-options.js";
import { readSeededSignin, type SeededSignin } from "./seeded-store-signin.js";

export type CheckpointStore = Readonly<{
  workspace: string; profileId: string; targets: CheckpointTargets; retainClone: () => void; signin?: SeededSignin;
}>;

type PreparedStore = Omit<CheckpointStore, "targets"> & { targets: () => Promise<CheckpointTargets> };

function seededStore(directory: string, size: SeededStoreSize, retainClone: () => void, logPush: boolean): PreparedStore {
  const stateRoot = dirname(nativeStatePath(directory));
  return { workspace: directory, profileId: basename(stateRoot), retainClone, signin: readSeededSignin(directory),
    targets: () => readCheckpointTargets(stateRoot, { ...size, logPush }) };
}

export async function openSeededStore(directory: string, size: SeededStoreSize, retainClone: () => void): Promise<CheckpointStore> {
  const store = seededStore(directory, size, retainClone, false);
  return { ...store, targets: await store.targets() };
}

export function withCheckpointStore<T>(mode: Exclude<CheckpointMode, { kind: "compare" }>, use: (store: PreparedStore) => Promise<T>,
  observe?: UpgradeObserver, logPush = false): Promise<T> {
  if (mode.kind === "seeded") return withSeededStore(mode.size, (directory, retain) => use(seededStore(directory, mode.size, retain, logPush)), { signin: true, logPush });
  return withBenchProfileClone(mode.profile, async (workspace, retainClone) => {
    const { stateRoot, activeProfileId } = await prepareBenchProfile(workspace, observe);
    return await use({ workspace, profileId: activeProfileId, targets: () => readCheckpointTargets(stateRoot), retainClone });
  });
}
