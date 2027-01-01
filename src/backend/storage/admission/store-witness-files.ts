import { timingSafeEqual } from "node:crypto";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { authoritySourceDatabaseIdentity } from "../sqlite/database-identity.js";
import { dirname, join } from "node:path";
import { z } from "zod";
import { noSymlinkAncestry, readPrivateFile } from "../configuration/credential-safe-file.js";
import { fsyncPath, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import type { StoreWitnessRefused, storeOwner } from "./stopped-store-witness.js";
import { mac, replaceWitnessFile, type Role } from "./store-witness-publication.js";
import { digest, Pin, StoreWitnessSchema, type Head, type StoreWitness } from "./store-witness-schema.js";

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

type Files = ReturnType<typeof witnessFiles>;
export function readSignedWitness<T>(Refused: Refusal, paths: Files, role: Role, schema: z.ZodType<T>): T | undefined {
  try {
    const file = readPrivateFile(paths[role], { label: "lock", maxBytes: 4096 });
    if (!file) return undefined;
    const parsed = z.strictObject({ value: schema, mac: digest }).parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
    if (!timingSafeEqual(mac(paths, role, parsed.value), Buffer.from(parsed.mac, "hex"))) throw new Refused("signature");
    return schema.parse(parsed.value);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    throw new Refused("invalid", error);
  }
}
export function same(left: unknown, right: unknown) { return canonicalJsonStringify(left) === canonicalJsonStringify(right); }
export function assertOwner(Refused: Refusal, store: Store, image: StoreWitness) {
  if (image.installationId !== store.binding.installationId || image.profileId !== store.binding.profileId
    || image.sourceDatabaseIdentity !== authoritySourceDatabaseIdentity({ kind: "profile", binding: store.binding })) throw new Refused("foreign");
}
export function initialEnrollmentStanding(Refused: Refusal, store: Store, paths: Files, { pin, image }: { pin: Head | undefined; image: StoreWitness | undefined }) {
  if (pin?.current !== null || !pin.pending || pin.replaced || pin.upgrade || (image && !same(image, pin.pending))) return "unrecognized";
  try {
    assertOwner(Refused, store, pin.pending);
    checkEnrollment(Refused, paths, pin.pending, "allow-missing");
    return "interrupted";
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return "conflicting";
  }
}

export function assertLayoutPending(Refused: Refusal, store: Store, paths: Files, expected: Head) {
  const latest = witnessFiles(Refused, store);
  if (!latest.key.equals(paths.key) || !same(readSignedWitness(Refused, latest, "pin", Pin), expected)
    || !same(readSignedWitness(Refused, latest, "witness", StoreWitnessSchema), expected.current)) throw new Refused("replay");
}

export function assertUnenrolledFiles(Refused: Refusal, paths: Files) {
  if (readPrivateFile(paths.enrolled, { label: "lock", maxBytes: 64 }) || readSignedWitness(Refused, paths, "witness", StoreWitnessSchema)) throw new Refused("pin-missing");
}
