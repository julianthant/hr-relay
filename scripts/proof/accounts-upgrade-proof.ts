import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readStrict } from "../../src/backend/storage/admission/installation/control-files.js";
import { controlUpgradeFile } from "../../src/backend/storage/admission/installation/control-upgrade-files.js";
import { ProfileVerifierDocumentSchema, StoppedRegistryV5Schema } from "../../src/backend/storage/admission/installation/profile-control-formats.js";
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
  readStrict(paths.marker, z.strictObject({ schemaVersion: z.literal(10) }));
  const registry = readStrict(paths.registry, StoppedRegistryV5Schema);
  const [person] = registry.profiles;
  const owners = readStrict(join(paths.machine, "profile-verifiers.json"), ProfileVerifierDocumentSchema).profiles;
  if (registry.profiles.length !== 1 || person?.lifecycle !== "ready" || !person.relayEmail || !person.lastSignedInAt
    || !person.registration.onboardingCompletion || person.registration.workspace || person.registration.onboardingCompletion.loginFree
    || person.credentialState !== "saved" || person.duoState !== "ready" || owners.length !== 1 || owners[0]?.profileId !== person.profileId) {
    throw new UpgradeProofError("historical-person-unproved");
  }
  const seal = controlUpgradeFile(join(paths.machine, "profile-pepper"), 32);
  const { relayEmail: _email, lastSignedInAt: _last, ...row } = person;
  const expected = ProfileRegistryDocumentSchema.parse({ ...registry, schemaVersion: 6, profiles: [row] });
  return { before, seal, expected };
}

export function convertedState(paths: Paths, source: ReturnType<typeof historicalSource>) {
  const after = inventory(paths, newFiles);
  readStrict(paths.marker, z.strictObject({ schemaVersion: z.literal(11) }));
  const current = readStrict(paths.registry, ProfileRegistryDocumentSchema);
  if (!isDeepStrictEqual(current, source.expected)) throw new UpgradeProofError("workspace-authority-changed");
  const seal = controlUpgradeFile(join(paths.machine, "authority-seal-key"), 32);
  if (!isDeepStrictEqual(seal, source.seal)) throw new UpgradeProofError("authority-seal-changed");
  const controls = [paths.registry, paths.witness, paths.marker].map(path => controlUpgradeFile(path));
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
