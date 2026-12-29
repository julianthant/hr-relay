import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import type { readMetaRow } from "../../../../src/backend/storage/sqlite/authority-connection.js";
export type ShutdownSnapshot = (path: string) => { tables: string; health: string; generation: number; notifications: string; writes: string;
  meta: ReturnType<typeof readMetaRow> };

export function storeSnapshot(store: ReturnType<typeof storeOwner>, snapshot: ShutdownSnapshot) {
  const files = [join(store.control, `stopped-store-${store.binding.profileId}.pin`),
    join(store.stateRoot, "machine", `stopped-store-${store.binding.profileId}.json`)] as const;
  const path = join(store.stateRoot, "profiles", store.binding.profileId, "state.db");
  let captured: { authority: ReturnType<ShutdownSnapshot>; images: string[]; authenticatedBytes: boolean } | undefined;
  const witness = requireStoreWitness(store, path, () => {
    const authority = snapshot(path);
    const key = readFileSync(join(store.stateRoot, "machine", "authority-seal-key"));
    const images = files.map(file => readFileSync(file).toString("base64"));
    const authenticatedBytes = images.every((bytes, index) => {
      const envelope: unknown = JSON.parse(Buffer.from(bytes, "base64").toString("utf8"));
      if (typeof envelope !== "object" || envelope === null || !("value" in envelope)) return false;
      const role = index === 0 ? "pin" : "witness";
      const mac = createHmac("sha256", key).update(`relay:stopped-store:${role}:v1\0`)
        .update(canonicalJsonStringify(envelope.value)).digest("hex");
      return bytes === Buffer.from(canonicalJsonStringify({ value: envelope.value, mac })).toString("base64");
    });
    captured = { authority, images, authenticatedBytes };
    return authority.meta;
  });
  if (captured === undefined) throw new Error("shutdown-snapshot-witness-lock-required");
  return { ...captured, paths: [...files, path] as const, witness: JSON.stringify(witness) };
}

export function shutdownPublications(store: ReturnType<typeof storeOwner>, before: string, after: string) {
  const sign = (role: "pin" | "witness", value: unknown) => {
    const key = readFileSync(join(store.stateRoot, "machine", "authority-seal-key"));
    const mac = createHmac("sha256", key).update(`relay:stopped-store:${role}:v1\0`)
      .update(canonicalJsonStringify(value)).digest("hex");
    return Buffer.from(canonicalJsonStringify({ value, mac })).toString("base64");
  };
  const prior: unknown = JSON.parse(before), next: unknown = JSON.parse(after);
  return [sign("pin", { current: prior, pending: next }), sign("witness", next), sign("pin", { current: next })];
}
