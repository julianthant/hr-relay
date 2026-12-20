import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { fileIdentityObservation, readPrivateFile } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { assertNoReparsePath } from "../../src/backend/storage/private-path.js";
import { ProfileVerifierDocumentSchema, StoppedRegistryV5Schema } from "../../src/backend/storage/stopped-login-formats.js";
import { ProfileRegistryDocumentSchema } from "../../src/models/profiles/profile.js";

export class UpgradeProofError extends Error {}

interface Paths {
  machine: string;
  registry: string;
  marker: string;
  witness: string;
  intent: string;
}

const oldFiles = ["profile-pepper", "profile-registry-version.json", "profile-verifiers.json", "profiles.json"] as const;
const newFiles = ["authority-seal-key", "profile-registry-version.json", "profiles.json"] as const;

function proofFile(path: string, maxBytes = 1_048_576) {
  for (let part = path; ; part = dirname(part)) {
    assertNoReparsePath(part);
    if (part === dirname(part)) break;
  }
  const file = readPrivateFile(path, { label: "lock", maxBytes });
  if (!file) throw new UpgradeProofError("upgrade-artifact-missing");
  return file;
}

function readDocument<T>(path: string, schema: z.ZodType<T>) {
  return schema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(proofFile(path).bytes)));
}

function fingerprint(path: string, maxBytes?: number) {
  const { identity, bytes } = proofFile(path, maxBytes);
  return { ...fileIdentityObservation(identity), digest: createHash("sha256").update(bytes).digest("hex") };
}

function inventory(paths: Paths, expected: readonly string[]) {
  const names = [...new Set([...oldFiles, ...newFiles])].sort().filter(name => {
    const file = lstatSync(join(paths.machine, name), { throwIfNoEntry: false });
    if (file === undefined) return false;
    if (!file.isFile()) throw new UpgradeProofError("upgrade-artifact-invalid");
    return true;
  });
  if (!isDeepStrictEqual(names, expected)) throw new UpgradeProofError("upgrade-inventory-mismatch");
  if (lstatSync(paths.intent, { throwIfNoEntry: false })) throw new UpgradeProofError("upgrade-recovery-pending");
  return names;
}

export function historicalSource(paths: Paths) {
  const before = inventory(paths, oldFiles);
  readDocument(paths.marker, z.strictObject({ schemaVersion: z.literal(10) }));
  const registry = readDocument(paths.registry, StoppedRegistryV5Schema);
  const [person] = registry.profiles;
  const owners = readDocument(join(paths.machine, "profile-verifiers.json"), ProfileVerifierDocumentSchema).profiles;
  if (registry.profiles.length !== 1 || person?.lifecycle !== "ready" || !person.relayEmail || !person.lastSignedInAt
    || !person.registration.onboardingCompletion || person.registration.workspace || person.registration.onboardingCompletion.loginFree
    || person.credentialState !== "saved" || person.duoState !== "ready" || owners.length !== 1 || owners[0]?.profileId !== person.profileId) {
    throw new UpgradeProofError("historical-person-unproved");
  }
  const seal = fingerprint(join(paths.machine, "profile-pepper"), 32);
  const { relayEmail: _email, lastSignedInAt: _last, ...row } = person;
  const expected = ProfileRegistryDocumentSchema.parse({ ...registry, schemaVersion: 6, profiles: [row] });
  return { before, seal, expected };
}

export function convertedState(paths: Paths, source: ReturnType<typeof historicalSource>) {
  const after = inventory(paths, newFiles);
  readDocument(paths.marker, z.strictObject({ schemaVersion: z.literal(11) }));
  const current = readDocument(paths.registry, ProfileRegistryDocumentSchema);
  if (!isDeepStrictEqual(current, source.expected)) throw new UpgradeProofError("workspace-authority-changed");
  const seal = fingerprint(join(paths.machine, "authority-seal-key"), 32);
  if (!isDeepStrictEqual(seal, source.seal)) throw new UpgradeProofError("authority-seal-changed");
  const controls = [paths.registry, paths.witness, paths.marker].map(path => fingerprint(path));
  return { after, controls, seal };
}

const InventorySchema = z.strictObject({
  before: z.array(z.enum(oldFiles)).refine(names => isDeepStrictEqual(names, oldFiles)),
  after: z.array(z.enum(newFiles)).refine(names => isDeepStrictEqual(names, newFiles)),
});
const required = ["registry", "witness", "marker", "damaged-backup", "direct-open"] as const;

export function proofEvidence(observations: readonly unknown[]) {
  const inventories = observations.filter(value => typeof value === "object" && value !== null);
  const listing = InventorySchema.safeParse(inventories[0]);
  if (inventories.length !== 1 || !listing.success) throw new UpgradeProofError("conversion-listing-unproved");
  for (const step of required) {
    if (observations.filter(value => value === step).length !== 1) throw new UpgradeProofError(`upgrade-unproved-${step}`);
  }
  return { ...listing.data, verified: required };
}
