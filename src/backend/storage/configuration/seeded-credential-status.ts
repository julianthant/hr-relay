import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeAdmission } from "../admission/admission.js";
import { noSymlinkAncestry, statDirectory, type DirectoryIdentity } from "./credential-safe-file.js";

export function seededCredentialOperationPending(admission: RuntimeAdmission): boolean {
  admission.assertProfileRuntime();
  const { profileId, installationId } = admission.profileBinding;
  const context = admission.readInstallationContext();
  if (context === undefined || context.locator.installationId !== installationId
    || admission.stateRoot !== join(context.locator.stateRoot, "profiles", profileId)) throw new Error("seeded-credential-binding-invalid");
  const machine = join(context.locator.stateRoot, "machine");
  const ancestry = new Map<string, DirectoryIdentity>();
  const operations = join(machine, "credential-operations");
  if (noSymlinkAncestry(operations, ancestry)
    && lstatSync(join(operations, `${profileId}.json`), { throwIfNoEntry: false }) !== undefined) return true;
  const personal = join(admission.stateRoot, "credentials");
  for (const directory of [personal, join(machine, "duo-credentials"), join(machine, "credential-keys")]) {
    if (!noSymlinkAncestry(directory, ancestry)) throw new Error("seeded-credential-directory-missing");
    statDirectory(directory, "seeded credential directory", 0o700);
    if (readdirSync(directory).some(name => directory === personal
      ? name !== "protected.json" && name !== "chatgpt-account.json"
      : name.startsWith(`.${profileId}.`))) return true;
  }
  return false;
}
