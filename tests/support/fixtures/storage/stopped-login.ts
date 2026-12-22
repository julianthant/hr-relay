import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ProfileVerifierDocumentSchema, StoppedRegistryV5Schema } from "../../../../src/backend/storage/stopped-login-formats.js";
import { ProfileRegistryDocumentSchema } from "../../../../src/models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

export function stoppedLoginFiles(machine: string, ids: readonly string[]) {
  renameSync(join(machine, "authority-seal-key"), join(machine, "profile-pepper"));
  const verifiers = ProfileVerifierDocumentSchema.parse({ schemaVersion: 1, profiles: ids.map((profileId, index) => ({
    profileId, emailKey: createHash("sha256").update(String(index)).digest("hex"), salt: "a".repeat(32),
    passwordVerifier: "b".repeat(64), consecutiveFailures: 5, lockedUntilMs: Number.MAX_SAFE_INTEGER,
  })) });
  writeFileSync(join(machine, "profile-verifiers.json"), JSON.stringify(verifiers), { flag: "wx", mode: 0o600 });
}

export function stoppedLoginStore(root: string, workspace: string, loginFree = false) {
  const machine = join(root, "machine"), control = join(workspace, ".tracker", "control");
  const registry = join(machine, "profiles.json"), witness = join(control, "profile-registry.json"), marker = join(machine, "profile-registry-version.json");
  const current = ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(registry, "utf8")));
  const profiles = current.profiles.map(row => {
    const person = { ...row, lastSignedInAt: row.createdAt };
    if (row.registration.workspace) return person;
    if (!loginFree) return { ...person, relayEmail: "fixture@example.invalid" };
    const onboardingCompletion = { ...row.registration.onboardingCompletion, loginFree: true };
    return { ...person, registration: { ...row.registration, onboardingCompletion } };
  });
  const prior = StoppedRegistryV5Schema.parse({ ...current, schemaVersion: 5, profiles });
  const before = z.looseObject({ digest: z.string() }).parse(JSON.parse(readFileSync(witness, "utf8")));
  stoppedLoginFiles(machine, loginFree ? [] : current.profiles.filter(row => !row.registration.workspace).map(row => row.profileId));
  writeFileSync(registry, JSON.stringify(prior));
  writeFileSync(witness, JSON.stringify({ ...before, digest: createHash("sha256").update(canonicalJsonStringify(prior)).digest("hex") }));
  writeFileSync(marker, JSON.stringify({ schemaVersion: 10 }));
  return { current, prior, machine, registry, witness, marker, intent: join(control, "login-removal.json") };
}
