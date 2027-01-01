import { dirname } from "node:path";
import { credentialHeadTransition } from "../../../rules/storage/credential-head.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { sameDirectory, noSymlinkAncestry, PrivateFileLockUnavailableError, PrivateFileReadTransitionError, readPrivateFile,
  statDirectory, withOperationProof, type DirectoryIdentity } from "./credential-safe-file.js";
import { CanonicalCredentialHeadSchema, type Head, maxBytes } from "./canonical-credential-format.js";
import { parse, keyBytes, authenticateHead, open } from "./canonical-credential-crypto.js";
import { headRefusal, canonicalCredentialHeadReading, canonicalPaths } from "./canonical-credential-paths.js";
import { inspectCanonicalNamespace } from "./canonical-credential-namespace.js";
import { type CanonicalCredentialKind, type CanonicalCredentialRecord, type CredentialCode, CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

function accessState(admissionInput: RuntimeAdmission,
  options: Readonly<{ beforeReplace?: () => void; afterReplace?: (target: CanonicalCredentialKind | "head") => void }>, assertRead: () => void,
  clock: Clock = systemClock) {
  const admission = requireRuntimeAdmission(admissionInput), canonical = canonicalPaths(admission);
  const { binding, directory, headPath, operationPath } = canonical, paths = canonical.records;
  const ancestry = new Map<string, DirectoryIdentity>();
  const generation: { current?: Readonly<{ generation: number; keyId: string }> } = {};
  const ownedStages = new Map<string, Readonly<{ bytes: Buffer; kind?: CanonicalCredentialKind; identity?: DirectoryIdentity }>>();
  const epoch = { value: 0 };
  return { admission, canonical, binding, directory, headPath, operationPath, paths, options, assertRead, clock, ancestry, generation, ownedStages, epoch };
}

export function credentialAccess(admissionInput: RuntimeAdmission,
  options: Readonly<{ beforeReplace?: () => void; afterReplace?: (target: CanonicalCredentialKind | "head") => void }>, assertRead: () => void,
  clock: Clock = systemClock) {
  const state = accessState(admissionInput, options, assertRead, clock);
  const assertAccess = bindAssertAccess(state), translate = bindTranslate(state), authenticateReadHead = bindAuthenticateReadHead(state);
  const readHead = bindReadHead({ ...state, assertAccess, authenticateReadHead });
  function assertCurrent(): void { try { readHead(); } catch (error) { translate(error); } }
  const read = bindRead({ ...state, readHead, translate });
  return { ...state, assertAccess, translate, readHead, assertCurrent, read };
}

export type CredentialAccess = ReturnType<typeof credentialAccess>;

type HeadFile = ReturnType<typeof readPrivateFile>;
type ReadHeadProof = { head: Head; file: HeadFile };
type CredentialAccessState = ReturnType<typeof accessState>;
function bindAssertAccess({ admission, directory, ancestry }: CredentialAccessState) {
  return function assertAccess(): void {
    admission.assertLive();
    if (!noSymlinkAncestry(directory, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    statDirectory(directory, "canonical credential head", 0o700);
  };
}

function bindTranslate({ admission }: CredentialAccessState) {
  return function translate(error: unknown, code: CredentialCode = "CREDENTIAL_UNAVAILABLE"): never {
    const sourceClosureUnproved = hasUnprovedSourceClosure(error);
    if (sourceClosureUnproved) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    if (error instanceof CanonicalCredentialError) throw error;
    const busy = code === "CREDENTIAL_UNAVAILABLE" && !sourceClosureUnproved
      && (error instanceof PrivateFileLockUnavailableError || error instanceof PrivateFileReadTransitionError);
    throw new CanonicalCredentialError(busy ? "CREDENTIAL_BUSY" : code, { cause: error });
  };
}

function bindAuthenticateReadHead({ binding }: CredentialAccessState) {
  return function authenticateReadHead(file: HeadFile, prior?: ReadHeadProof) {
    if (file !== undefined && prior?.file !== undefined && sameDirectory(file.identity, prior.file.identity) && file.bytes.equals(prior.file.bytes)) {
      return { head: prior.head, key: keyBytes(prior.head) };
    }
    const parsed = file === undefined ? undefined : CanonicalCredentialHeadSchema.safeParse(parse(file.bytes));
    const reading = canonicalCredentialHeadReading(parsed === undefined ? "absent" : parsed.success ? parsed.data : "unparseable", "absent");
    if ("inconsistent" in reading) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_REQUIRED");
    if ("head" in reading && (reading.head.installationId !== binding.installationId || reading.head.profileId !== binding.profileId)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    const access = credentialHeadTransition(reading.state, "read");
    if ("refused" in access) throw headRefusal(access.refused);
    if (reading.state !== "active") throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    return { head: reading.head, key: authenticateHead(reading.head) };
  };
}

function bindReadHead({ canonical, operationPath, headPath, assertRead, assertAccess, ownedStages, ancestry, authenticateReadHead, generation }:
  CredentialAccessState & { assertAccess: () => void; authenticateReadHead: ReturnType<typeof bindAuthenticateReadHead> }) {
  return function readHead(prior?: ReadHeadProof, abandonedStages?: ReadonlySet<string>) {
    return withOperationProof(() => {
      assertRead();
      assertAccess();
      if (readPrivateFile(operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 }) !== undefined) throw new CanonicalCredentialError("CREDENTIAL_BUSY");
      const file = readPrivateFile(headPath, { label: "lock", maxBytes });
      const { head, key } = authenticateReadHead(file, prior);
      inspectCanonicalNamespace({ paths: canonical, head, key, owned: ownedStages, assertCurrent: assertAccess, ancestry, ...(abandonedStages === undefined ? {} : { abandonedStages }) });
      if (generation.current !== undefined
        && (head.generation !== generation.current.generation || head.key.keyId !== generation.current.keyId)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      generation.current ??= { generation: head.generation, keyId: head.key.keyId };
      assertAccess(); assertRead(); return { head, key, file };
    });
  };
}

function bindRead({ paths, ancestry, readHead, translate }: CredentialAccessState & { readHead: ReturnType<typeof bindReadHead>; translate: ReturnType<typeof bindTranslate> }) {
  return function read(kind: CanonicalCredentialKind, abandonedStages?: ReadonlySet<string>): CanonicalCredentialRecord | undefined {
    return withOperationProof(() => {
      const proof = readHead(undefined, abandonedStages);
      if (!noSymlinkAncestry(dirname(paths[kind]), ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      const file = readPrivateFile(paths[kind], { label: "protected.json", maxBytes });
      if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      const record = open(proof.head, proof.key, kind, file.bytes);
      try { readHead(proof, abandonedStages); } catch (error) { translate(error); }
      return record;
    });
  };
}
