import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { RuntimeAdmission } from "./admission/admission.js";
import type { StoppedBrowserRootsDocument } from "./browser-root-contract.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";
import { registryReads } from "./browser-root-reads.js";
import { encode, increment, same, type BrowserRegistryDraft } from "./browser-root-rows.js";
import { withPrivateFileLock } from "./configuration/credential-safe-file.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "./private-path.js";
import { retainAuthoritySourceClosure } from "./source-closure.js";

export function registryStorage(input: RuntimeAdmission, recovery: boolean) {
  const { custody, read, readLocked, inventory } = registryReads(input, recovery);
  const { directory, assertHeld, parseDocument, stages, path, admission, lifetime, retain } = custody;
  function mutate<T>(body: (document: StoppedBrowserRootsDocument) => Readonly<{ document: BrowserRegistryDraft; result: T }>,
    guard: () => void = assertHeld): T {
    let publicationStarted = false;
    try { assertHeld(); return withPrivateFileLock(directory, ".browser-roots.lock", () => {
      const prior = readLocked(), outcome = body(prior), next = parseDocument({ ...outcome.document, revision: increment(prior.revision) });
      if (next.installationId !== prior.installationId) throw new BrowserRootUnavailableError();
      const stage = join(directory, `.browser-roots.${randomUUID()}.tmp`), bytes = encode(next);
      guard(); publicationStarted = true; writePrivateStage(stage, bytes); stages.add(stage); fsyncPath(directory);
      const current = readLocked();
      if (!same(current, prior)) throw new BrowserRootUnavailableError();
      guard(); replacePrivateFile(stage, path); stages.delete(stage); fsyncPath(directory);
      if (!same(readLocked(), next)) throw new BrowserRootUnavailableError();
      return outcome.result;
    }); } catch (error) {
      if (publicationStarted) retain(retainAuthoritySourceClosure([error], { admission, directory: { path, stages, lifetime } }));
      return retain(error);
    }
  }
  return { ...custody, read, inventory, mutate };
}

export type RegistryStorage = ReturnType<typeof registryStorage>;
