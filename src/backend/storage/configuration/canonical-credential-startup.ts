import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { credentialHeadStateOf, credentialHeadTransition } from "../../../rules/storage/credential-head.js";
import { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { fsyncPath } from "../private-path.js";
import { credentialKeyCustody } from "./credential-key-custody.js";
import { capturePriorPrivateFileLock, noSymlinkAncestry, readPrivateFile, removeExactPath, statDirectory, type DirectoryIdentity } from "./credential-safe-file.js";
import { CanonicalCredentialHeadSchema, maxBytes } from "./canonical-credential-format.js";
import { parse, authenticateHead, open } from "./canonical-credential-crypto.js";
import { kinds, CreateOperation, EraseOperation, canonicalCredentialHeadReading, fixedCanonicalPaths, reenrolStageOwner } from "./canonical-credential-paths.js";
import { inspectCreatePrefix, inspectErasePrefix } from "./canonical-credential-prefix.js";
import { inspectCanonicalNamespace } from "./canonical-credential-namespace.js";
import { CanonicalCredentialError, CredentialMaintenanceHold } from "./canonical-credential-errors.js";

function captureAbandonedSignUpHead(paths: ReturnType<typeof fixedCanonicalPaths>, guard: () => void): () => void {
  const { directory, binding: { installationId, profileId } } = paths;
  const held = (cause?: unknown) => new CredentialMaintenanceHold("CREDENTIAL_ABANDONED_SIGNUP_HELD", cause === undefined ? undefined : { cause });
  if (lstatSync(paths.operationPath, { throwIfNoEntry: false }) !== undefined || lstatSync(paths.records.duo, { throwIfNoEntry: false }) !== undefined
    || readdirSync(directory).some(name => name.startsWith(`.${profileId}.`) && name !== `.${profileId}.writer.lock` && name !== `.${profileId}.chatgpt.lock`)) throw held();
  const file = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (file === undefined) throw held();
  const parsed = CanonicalCredentialHeadSchema.safeParse(parse(file.bytes)), head = parsed.success ? parsed.data : "unparseable";
  const state = credentialHeadStateOf(head, "absent");
  if (typeof head === "string" || typeof state !== "string" || "refused" in credentialHeadTransition(state, "remove-tombstone")
    || head.installationId !== installationId || head.profileId !== profileId
    || head.key.installationId !== installationId || head.key.profileId !== profileId) throw held();
  try { credentialKeyCustody.assertAbsent({ installationId, profileId, keyId: head.key.keyId }); } catch (cause) { throw held(cause); }
  return () => {
    guard();
    if (!readPrivateFile(paths.headPath, { label: "lock", maxBytes })?.bytes.equals(file.bytes)) throw held();
    removeExactPath(paths.headPath, file.identity, false, "credential-abandoned-head-changed"); fsyncPath(directory);
  };
}

const startupStageRepairs = new WeakMap<RuntimeLifetimeLock, number>();

export function takeCanonicalCredentialStartupStageRepairs(lifetime: RuntimeLifetimeLock): number {
  const count = startupStageRepairs.get(lifetime) ?? 0;
  startupStageRepairs.delete(lifetime);
  return count;
}

export function captureCanonicalCredentialStartupLocks(lifetime: RuntimeLifetimeLock, workspace: string,
  machineRoot: string, installation: Readonly<{ installationId: string; abandonable: (profileId: string) => boolean }>): readonly (() => void)[] {
  const { installationId, abandonable } = installation;
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const assertCurrent = () => lifetime.assertStartupWorkspace(workspace);
  const directory = join(machineRoot, "machine", "credential-keys"), operations = join(machineRoot, "machine", "credential-operations");
  const ancestry = new Map<string, DirectoryIdentity>(), removals: (() => void)[] = [], profiles = new Set<string>();
  const guard = () => {
    assertCurrent();
    for (const path of [directory, operations]) if (noSymlinkAncestry(path, ancestry)) statDirectory(path, "canonical credential directory", 0o700);
  };
  guard();
  for (const path of [directory, operations]) {
    if (!noSymlinkAncestry(path, ancestry)) continue;
    for (const name of readdirSync(path)) {
      const match = path === operations ? /^([a-f0-9-]+)\.json$/u.exec(name)
        : /^(?:([a-f0-9-]+)\.json|\.([a-f0-9-]{36})\..+)$/u.exec(name);
      if (match === null) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
      profiles.add(z.uuid().parse(match[1] ?? match[2]));
    }
  }
  for (const profileId of profiles) {
    const profileRoot = join(machineRoot, "profiles", profileId), paths = fixedCanonicalPaths(machineRoot, profileRoot, { installationId, profileId });
    guard();
    if (abandonable(profileId) && lstatSync(profileRoot, { throwIfNoEntry: false }) === undefined) removals.push(captureAbandonedSignUpHead(paths, guard));
    else inspectStartupProfile(paths, { ancestry, guard, removals, lifetime });
    for (const suffix of ["writer", "chatgpt"]) {
      guard();
      const remove = capturePriorPrivateFileLock(directory, `.${profileId}.${suffix}.lock`);
      if (remove !== undefined) removals.push(() => { guard(); remove(); });
    }
  }
  guard(); return removals;
}

type Startup = {
  ancestry: Map<string, DirectoryIdentity>; guard: () => void; removals: (() => void)[]; lifetime: RuntimeLifetimeLock;
};

function captureStages(paths: ReturnType<typeof fixedCanonicalPaths>, startup: Startup) {
  const { guard, removals, lifetime, ancestry } = startup, { profileId } = paths.binding;
  const stages = new Set<string>();
  for (const stageDirectory of [paths.directory, dirname(paths.records.duo), dirname(paths.records.protected)]) {
    for (const name of readdirSync(stageDirectory)) {
      const ordinary = /^\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.canonical\.tmp$/u.exec(name);
      const reenrol = reenrolStageOwner(paths, stageDirectory, name) !== undefined;
      if (!reenrol && (ordinary?.[1] !== profileId || !z.uuidv4().safeParse(ordinary[2]).success)) continue;
      guard(); const path = join(stageDirectory, name), stage = readPrivateFile(path, { label: "protected.json", maxBytes });
      if (stage === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      stages.add(path);
      removals.push(() => {
        guard();
        noSymlinkAncestry(stageDirectory, ancestry);
        removeExactPath(path, stage.identity, false, "credential-stage-changed");
        fsyncPath(stageDirectory);
        startupStageRepairs.set(lifetime, (startupStageRepairs.get(lifetime) ?? 0) + 1);
      });
    }
  }
  return stages;
}

function inspectStartupHead(paths: ReturnType<typeof fixedCanonicalPaths>, startup: Startup) {
  const { guard, ancestry } = startup, { directory, binding: { installationId, profileId } } = paths;
  const file = readPrivateFile(paths.headPath, { label: "lock", maxBytes });
  if (file === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const parsed = CanonicalCredentialHeadSchema.parse(parse(file.bytes));
  if (parsed.installationId !== installationId || parsed.profileId !== profileId) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  const reading = canonicalCredentialHeadReading(parsed, "absent");
  if ("inconsistent" in reading) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
  if (reading.state === "active") {
    const head = reading.head;
    guard(); const key = authenticateHead(head);
    const stages = captureStages(paths, startup);
    inspectCanonicalNamespace({ paths, head, key, owned: new Map(), assertCurrent: guard, ancestry, abandonedStages: stages });
    for (const kind of kinds) {
      guard(); const record = readPrivateFile(paths.records[kind], { label: "protected.json", maxBytes });
      if (record === undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
      open(head, key, kind, record.bytes);
    }
  } else {
    for (const path of Object.values(paths.records)) if (readPrivateFile(path, { label: "protected.json", maxBytes }) !== undefined) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    if (readdirSync(dirname(paths.records.protected)).length !== 0
      || readdirSync(directory).some(name => name.startsWith(`.${profileId}.`) && name !== `.${profileId}.writer.lock`)) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
  }
}

function inspectStartupProfile(paths: ReturnType<typeof fixedCanonicalPaths>, startup: Startup): void {
  const { directory, operations } = paths, { ancestry, guard } = startup;
  for (const path of [directory, operations, dirname(paths.records.protected), dirname(paths.records.duo)]) {
    if (!noSymlinkAncestry(path, ancestry)) throw new CanonicalCredentialError("CREDENTIAL_UNAVAILABLE");
    statDirectory(path, "canonical credential directory", 0o700);
  }
  const pending = readPrivateFile(paths.operationPath, { label: "lock", maxBytes: 100 * 1024 * 1024 });
  if (pending !== undefined) {
    const create = CreateOperation.safeParse(parse(pending.bytes));
    if (create.success) {
      let key: Buffer;
      try { key = authenticateHead(create.data.head); }
      catch (cause) { throw new CredentialMaintenanceHold("CREDENTIAL_CREATE_KEY_MISSING", { cause }); }
      inspectCreatePrefix(paths, create.data, key, guard);
    } else {
      const erase = EraseOperation.safeParse(parse(pending.bytes));
      if (!erase.success) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
      inspectErasePrefix(paths, erase.data, guard);
    }
  } else {
    inspectStartupHead(paths, startup);
  }
}
