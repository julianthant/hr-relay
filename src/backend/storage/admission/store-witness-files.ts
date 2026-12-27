import { dirname, join } from "node:path";
import { z } from "zod";
import { noSymlinkAncestry, readPrivateFile } from "../configuration/credential-safe-file.js";
import { fsyncPath, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import type { StoreWitnessRefused, storeOwner } from "./stopped-store-witness.js";
import { replaceWitnessFile } from "./store-witness-publication.js";
import type { StoreWitness } from "./store-witness-schema.js";

type Store = ReturnType<typeof storeOwner>;
type Refusal = typeof StoreWitnessRefused;

function readStoreKey(Refused: Refusal, store: Store, machine: string) {
  let keyName = "authority-seal-key";
  if (store.assertRestoreHeld) {
    store.assertRestoreHeld();
    const file = readPrivateFile(join(machine, "profile-registry-version.json"), { label: "lock", maxBytes: 1_048_576 });
    if (!file) throw new Refused("restore-control");
    const marker = z.strictObject({ schemaVersion: z.union([z.literal(10), z.literal(11)]) }).parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
    if (marker.schemaVersion === 10) keyName = "profile-pepper";
  }
  const key = readPrivateFile(join(machine, keyName), { label: "lock", maxBytes: 32 });
  if (key?.bytes.length !== 32) throw new Refused("key");
  return key.bytes;
}

export function witnessFiles(Refused: Refusal, store: Store, capturedKey?: Buffer) {
  const { control, stateRoot, binding } = store;
  const machine = join(stateRoot, "machine"), name = `stopped-store-${binding.profileId}`;
  if (!noSymlinkAncestry(control, new Map()) || !noSymlinkAncestry(machine, new Map())) throw new Refused("root");
  return { enrolled: join(control, name + ".enrolled"), pin: join(control, name + ".pin"), witness: join(machine, name + ".json"),
    lock: name + ".lock", key: capturedKey ?? readStoreKey(Refused, store, machine) };
}

export function checkEnrollment(Refused: Refusal, paths: ReturnType<typeof witnessFiles>, image: StoreWitness,
  mode: "require" | "create" | "allow-missing" | "upgrade" = "require") {
  const identity = Buffer.from(image.version === 1 ? image.profileId : "2:" + image.profileId);
  try {
    const marker = readPrivateFile(paths.enrolled, { label: "lock", maxBytes: 64 });
    if (marker?.bytes.equals(identity)) return;
    if (mode === "upgrade" && marker?.bytes.equals(Buffer.from(image.profileId))) {
      return replaceWitnessFile(paths.enrolled, identity);
    }
    if (marker || mode === "require" || mode === "upgrade") throw new Refused("enrollment");
    if (mode === "allow-missing") return;
    writePrivateStage(paths.enrolled, identity);
    fsyncPath(dirname(paths.enrolled));
  } catch (error) {
    if (hasUnprovedSourceClosure(error) || error instanceof Refused) throw error;
    throw new Refused("enrollment", error);
  }
}
