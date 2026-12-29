import { deepFreeze } from "../../rules/validation/immutability.js";
import { StoppedBrowserRootsV1Schema, StoppedBrowserRootsV2Schema, parseStoppedBrowserRootUpgradeSource,
  type StoppedBrowserRootsDocument, type StoppedBrowserRoot, BrowserRootSchema, BrowserRootsSchema } from "./browser-root-contract.js";
import { readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RuntimeAdmission } from "./admission/admission.js";
import { requireRuntimeAdmission } from "./admission/admission-identity.js";
import { noSymlinkAncestry, readPrivateFile, withPrivateFileLock, type DirectoryIdentity } from "./configuration/credential-safe-file.js";
import { type createBrowserSourceRecovery, hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "./source-closure.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";

const RelativePath = BrowserRootSchema.shape.directory;
function registryFormat(admission: RuntimeAdmission, recovery: boolean) {
  let format: 1 | 2 | 3 | undefined = recovery ? undefined : 3;
  function parseDocument(value: unknown): StoppedBrowserRootsDocument {
    if (format === undefined) {
      admission.browserRegistry.assertAutomaticRestoreBrowserRegistry();
      const document = parseStoppedBrowserRootUpgradeSource(value);
      format = document.schemaVersion;
      return document;
    }
    return format === 1 ? StoppedBrowserRootsV1Schema.parse(value) : format === 2 ? StoppedBrowserRootsV2Schema.parse(value) : BrowserRootsSchema.parse(value);
  }
  function parseRow(value: unknown): StoppedBrowserRoot {
    if (format === undefined) throw new BrowserRootUnavailableError();
    return format === 1 ? StoppedBrowserRootsV1Schema.shape.roots.element.parse(value)
      : format === 2 ? StoppedBrowserRootsV2Schema.shape.roots.element.parse(value) : BrowserRootSchema.parse(value);
  }
  return { parseDocument, parseRow };
}

function registryCustody(input: RuntimeAdmission, recovery: boolean) {
  const admission = requireRuntimeAdmission(input), binding = admission.browserRegistry.captureBrowserRegistryContext(), lifetime = admission.lifetime;
  const directory = join(binding.machineRoot, "machine"), path = join(directory, "browser-roots.json");
  const ancestry = new Map<string, DirectoryIdentity>();
  const stages = new Set<string>();
  const signupRecoveries = new Map<string, ReturnType<typeof createBrowserSourceRecovery>>();
  const { parseDocument, parseRow } = registryFormat(admission, recovery);
  function assertHeld(): void {
    admission.browserRegistry.assertBrowserRegistryCustody();
    lifetime.assertSourceCustody();
    if (recovery) admission.browserRegistry.assertAutomaticRestoreBrowserRegistry();
  }
  function retain(error: unknown): never {
    if (hasUnprovedSourceClosure(error)) {
      admission.retainSourceClosure(error);
      lifetime.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission, directory: { path, lifetime } });
    }
    throw error instanceof BrowserRootUnavailableError ? error : new BrowserRootUnavailableError({ cause: error });
  }
  function relativeDirectory(value: string): string {
    if (!isAbsolute(value) || resolve(value) !== value) throw new BrowserRootUnavailableError();
    return RelativePath.parse(relative(binding.machineRoot, value).split(sep).join("/"));
  }
  return { admission, binding, directory, path, lifetime, stages, ancestry, signupRecoveries, parseDocument, parseRow, assertHeld, retain, relativeDirectory };
}

export function registryReads(input: RuntimeAdmission, recovery: boolean) {
  const custody = registryCustody(input, recovery);
  const { directory, assertHeld, retain, ancestry, path, stages, parseDocument, binding } = custody;
  function read(): StoppedBrowserRootsDocument {
    try {
      assertHeld();
      return withPrivateFileLock(directory, ".browser-roots.lock", readLocked);
    } catch (error) { return retain(error); }
  }
  function readLocked(): StoppedBrowserRootsDocument {
    try {
      assertHeld();
      if (!noSymlinkAncestry(directory, ancestry)) throw new BrowserRootUnavailableError();
      if (readdirSync(directory).some(name => name.startsWith(".browser-roots.") && name !== ".browser-roots.lock"
        && !stages.has(join(directory, name)))) throw new BrowserRootUnavailableError();
      const file = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new BrowserRootUnavailableError();
      const document = parseDocument(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      if (document.installationId !== binding.installationId) throw new BrowserRootUnavailableError();
      return document;
    } catch (error) { return retain(error); }
  }
  function inventory() {
    assertHeld();
    return deepFreeze(read());
  }
  return { custody, read, readLocked, inventory };
}
