import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ProfileRegistryDocumentSchema } from "../../../../src/models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";

export function stoppedLoginFiles(machine: string, ids: readonly string[]) {
  renameSync(join(machine, "authority-seal-key"), join(machine, "profile-pepper"));
  writeFileSync(join(machine, "profile-verifiers.json"), JSON.stringify({ schemaVersion: 1, profiles: ids.map((profileId, index) => ({
    profileId, emailKey: createHash("sha256").update(String(index)).digest("hex"), salt: "a".repeat(32),
    passwordVerifier: "b".repeat(64), consecutiveFailures: 5, lockedUntilMs: Number.MAX_SAFE_INTEGER,
  })) }), { flag: "wx", mode: 0o600 });
}

export function stoppedLoginStore(root: string, workspace: string, loginFree = false) {
  const machine = join(root, "machine"), control = join(workspace, ".tracker", "control");
  const registry = join(machine, "profiles.json"), witness = join(control, "profile-registry.json"), marker = join(machine, "profile-registry-version.json");
  const current = ProfileRegistryDocumentSchema.parse(JSON.parse(readFileSync(registry, "utf8")));
  const prior = { ...current, schemaVersion: 5, profiles: current.profiles.map(row => ({ ...row, lastSignedInAt: row.createdAt, ...(row.registration.workspace ? {} : loginFree
    ? { registration: { ...row.registration, onboardingCompletion: { ...row.registration.onboardingCompletion, loginFree: true } } }
    : { relayEmail: "fixture@example.invalid" }) })) };
  const before = z.looseObject({ digest: z.string() }).parse(JSON.parse(readFileSync(witness, "utf8")));
  stoppedLoginFiles(machine, loginFree ? [] : current.profiles.filter(row => !row.registration.workspace).map(row => row.profileId));
  writeFileSync(registry, JSON.stringify(prior));
  writeFileSync(witness, JSON.stringify({ ...before, digest: createHash("sha256").update(canonicalJsonStringify(prior)).digest("hex") }));
  writeFileSync(marker, JSON.stringify({ schemaVersion: 10 }));
  return { current, machine, registry, witness, marker, intent: join(control, "login-removal.json") };
}
