import { publishLayoutStage } from "../layout-stage.js";
import { createHmac, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { darwinWitness, fsyncPath, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { readIntPragma, readTextPragma } from "../sqlite/authority-connection.js";
import type { StoreWitnessRefused } from "./stopped-store-witness.js";
import type { Head, StoreWitness } from "./store-witness-schema.js";

export type PublicationGuard = {
  check(): void;
  replace(stage: string, path: string, bytes: Buffer): void;
};
type Files = Readonly<{ pin: string; witness: string; key: Buffer; guard?: PublicationGuard }>;
export type Role = "pin" | "witness";

export function mac(paths: Files, role: Role, value: unknown) {
  return createHmac("sha256", paths.key).update(`relay:stopped-store:${role}:v1\0`).update(canonicalJsonStringify(value)).digest();
}

export function publish(paths: Files, role: Role, value: Head | StoreWitness, sync?: "full" | "barrier") {
  const bytes = Buffer.from(canonicalJsonStringify({ value, mac: mac(paths, role, value).toString("hex") }));
  replaceWitnessFile(paths[role], bytes, sync, paths.guard);
}

export function replaceWitnessFile(path: string, bytes: Buffer, sync?: "full" | "barrier", guard?: PublicationGuard) {
  const stage = join(dirname(path), `.stopped-store.${randomUUID()}.tmp`);
  guard?.check();
  if (guard) publishLayoutStage(stage, path, bytes, { mode: sync && "barrier", before: () => guard.replace(stage, path, bytes) });
  else {
    writePrivateStage(stage, bytes, sync && "barrier");
    replacePrivateFile(stage, path);
  }
  fsyncPath(dirname(path), sync);
  guard?.check();
}

export function witnessVolumes(Refused: typeof StoreWitnessRefused, input: { database: Parameters<typeof readIntPragma>[0]; path: string }, paths: Files) {
  if (process.platform !== "darwin") return { wal: undefined, machineSync: undefined };
  const { database, path } = input, { volume } = darwinWitness;
  if (readTextPragma(database, "journal_mode") !== "wal" || readIntPragma(database, "synchronous") !== 2) throw new Refused("wal-sync");
  const control = volume(dirname(paths.pin)), machine = volume(dirname(paths.witness)), db = volume(path), wal = path + "-wal";
  if (volume(wal) !== db) throw new Refused("wal-volume");
  const machineSync: "full" | "barrier" = machine === control ? "barrier" : "full";
  return { wal: db !== control || machine !== control ? wal : undefined, machineSync };
}

export function matchesCapture(prior: StoreWitness | null, capture: { digest: string; publication: string | undefined }) {
  return prior?.fences === capture.digest && (!capture.publication || capture.publication === prior.publication);
}

export function matchesGeneration(prior: StoreWitness | null, next: StoreWitness, upgrade?: Pick<StoreWitness, "generation" | "schemaVersion">) {
  const before = upgrade ?? { generation: next.generation - 1, schemaVersion: next.schemaVersion };
  return !prior || (prior.generation === before.generation && prior.schemaVersion === before.schemaVersion);
}

export function assertUpgradeablePin(Refused: typeof StoreWitnessRefused, pin: Head, epoch: string) {
  if (pin.pending && (pin.upgrade || pin.replaced || pin.pending.epoch !== epoch)) throw new Refused("transition");
}

export function matchesStoppedPublication(prior: StoreWitness, observed: StoreWitness, mode: "enroll" | "stop" | "restore", operationId?: string) {
  return prior.version === observed.version && (mode !== "restore" || prior.epoch === operationId);
}

export function matchesStartupUpgrade(prior: StoreWitness, source: Pick<StoreWitness, "schemaVersion" | "generation">, pin: Head | undefined) {
  return prior.schemaVersion === source.schemaVersion && prior.generation === source.generation && !pin?.replaced
    && pin?.pending?.version === 1 && pin.pending.epoch === prior.epoch && pin.pending.schemaVersion > prior.schemaVersion;
}

export function matchesWitness(image: StoreWitness, observed: StoreWitness) {
  return canonicalJsonStringify({ ...observed, publication: image.publication, epoch: image.epoch }) === canonicalJsonStringify(image);
}

export function stoppedWitnessVersion(pin: Head | undefined) {
  return pin?.pending?.version ?? pin?.current?.version;
}
