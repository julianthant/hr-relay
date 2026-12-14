import { fileStatus } from "./file-identity.js";
import type { StoppedBrowserRootsDocument, StoppedBrowserRoot } from "./browser-root-contract.js";
import { BrowserProfileStillClosingError } from "../../workflow-kit/session.js";
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RuntimeLifetimeLock } from "./admission/lifetime-lock.js";
import { sameDirectory, fileIdentityObservation } from "./configuration/credential-safe-file.js";
import { fsyncPath, privatePathRejects } from "./private-path.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "./source-closure.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";
import { assertRow, digest, increment, recoverLaunch, replaceRow, same } from "./browser-root-rows.js";
import { ProfileCustodyUnavailableError, runNativeBrowserProbe, profileReservations, type BrowserProfileProbeOptions } from "./browser-profile-paths.js";
import type { BrowserRootLaunchInput, RegistryOwners } from "./browser-root-owners.js";

type UnusedBody<T> = (unused: Readonly<{ remove(): void; assertCurrent(): void }>) => Promise<T>;

function captureOwner({ admission, lifetime, current, assertHeld }: RegistryOwners, owner?: BrowserRootLaunchInput) {
  const operation = owner === undefined ? admission.browserRegistry.assertBrowserRegistryMaintenance() : undefined;
  const expectedOwner = owner === undefined ? undefined : current(owner, true);
  const stoppedProcess = owner?.owner.kind === "worker" ? owner.owner.stoppedProcess : undefined;
  const assertStoppedRecovery = () => {
    if (stoppedProcess === undefined) throw new BrowserRootUnavailableError();
    const context = admission.readInstallationContext();
    if (context === undefined || !(lifetime instanceof RuntimeLifetimeLock)) throw new BrowserRootUnavailableError();
    lifetime.assertWorkspace(context.workspace); lifetime.assertOwnedChildClosed(stoppedProcess);
  };
  const signupOperation = owner?.owner.kind === "signup" ? admission.browserRegistry.assertBrowserRegistryCleanup(owner.profileId, owner.owner) : undefined;
  let stoppedRecoveryRequired = false;
  const assertOwner = () => {
    if (stoppedRecoveryRequired) assertStoppedRecovery();
    if (owner === undefined) {
      if (admission.browserRegistry.assertBrowserRegistryMaintenance() !== operation) throw new BrowserRootUnavailableError();
    } else if (!same(current(owner, true), expectedOwner)
      || owner.owner.kind === "signup" && admission.browserRegistry.assertBrowserRegistryCleanup(owner.profileId, owner.owner) !== signupOperation) {
      throw new BrowserRootUnavailableError();
    }
    assertHeld();
  };
  assertOwner();
  function requireRecovery() { stoppedRecoveryRequired = true; assertStoppedRecovery(); }
  return { operation, expectedOwner, stoppedProcess, assertOwner, requireRecovery, owner };
}

type Custody = ReturnType<typeof captureOwner>;

function assertPrior(prior: StoppedBrowserRoot, { owner, stoppedProcess, expectedOwner, requireRecovery }: Custody) {
  assertNativeOwner(prior, owner, stoppedProcess, expectedOwner);
  if (expectedOwner !== undefined && !same(prior.owner, expectedOwner)) {
    if (!isCommandRotation(prior, expectedOwner)) throw new BrowserRootUnavailableError();
  } else if (owner !== undefined && expectedOwner?.kind !== "signup" && prior.launch.state !== "closed") {
    requireRecovery();
  }
  if (prior.native !== undefined && stoppedProcess !== undefined) requireRecovery();
}

function isCommandRotation(prior: StoppedBrowserRoot, expectedOwner: NonNullable<Custody["expectedOwner"]>) {
  return prior.owner.kind === "command" && expectedOwner.kind === "command" && prior.launch.state === "closed";
}

function assertNativeOwner(prior: StoppedBrowserRoot, owner: Custody["owner"], stoppedProcess: Custody["stoppedProcess"], expectedOwner: Custody["expectedOwner"]) {
  if (owner !== undefined && (prior.native !== undefined && stoppedProcess === undefined && expectedOwner?.kind !== "signup"
    || prior.profileId !== owner.profileId)) throw new BrowserRootUnavailableError();
}

function beginProbe({ mutate, parseRow }: RegistryOwners, custody: Custody, root: string, profileDirectory: string) {
  const { operation, assertOwner } = custody;
  return mutate(document => {
    assertOwner();
    const prior = document.roots.find(row => row.directory === root);
    if (prior === undefined) throw new BrowserRootUnavailableError();
    assertPrior(prior, custody);
    const source = fileStatus(profileDirectory, true);
    if (source === undefined || !source.isDirectory() || source.isSymbolicLink() || privatePathRejects(profileDirectory, source, "private")
      || prior.native !== undefined && (!sameDirectory(prior.native.source, { device: source.dev, inode: source.ino }))) throw new BrowserRootUnavailableError();
    const row = parseRow({ ...prior, native: { operationId: operation?.operationId ?? randomUUID(),
      launchId: randomUUID(), generation: document.nextGeneration, source: fileIdentityObservation({ device: source.dev, inode: source.ino }),
      priorLaunchDigest: digest(prior.launch), phase: "probing" } });
    return { document: { ...replaceRow(document, prior, row), nextGeneration: increment(document.nextGeneration) }, result: row };
  }, assertOwner);
}

function verify(path: string): void {
  const file = fileStatus(path);
  if (file.isSymbolicLink() || privatePathRejects(path, file, "group-write")
    || !(file.isDirectory() || file.isFile()) || file.isFile() && (file.nlink !== 1 && file.nlink !== 1n)) throw new BrowserRootUnavailableError();
  if (file.isDirectory()) for (const name of readdirSync(path)) verify(join(path, name));
}

function probeState(context: RegistryOwners, custody: Custody, root: string, profileDirectory: string) {
  const { binding, read, mutate, parseRow } = context, { assertOwner } = custody;
  let captured = beginProbe(context, custody, root, profileDirectory);
  let removed = false;
  function assertExcluded(document?: StoppedBrowserRootsDocument): void {
    assertOwner(); assertRow(document ?? read(), captured);
    const source = fileStatus(profileDirectory, true);
    if (removed ? source !== undefined : source === undefined || captured.native === undefined
      || !sameDirectory({ device: source.dev, inode: source.ino }, captured.native.source)) throw new BrowserRootUnavailableError();
  }
  function advance(phase: "observed" | "deleting") {
    captured = mutate(document => {
      assertExcluded(document);
      const row = parseRow({ ...captured, native: { ...captured.native, phase } });
      return { document: replaceRow(document, captured, row), result: row };
    }, assertOwner);
  }
  function remove() {
    assertExcluded();
    if (captured.native?.phase !== "observed" || removed) throw new BrowserRootUnavailableError();
    advance("deleting");
    verify(profileDirectory); assertExcluded(); rmSync(profileDirectory, { recursive: true });
    if (fileStatus(profileDirectory, true) !== undefined) throw new BrowserRootUnavailableError();
    fsyncPath(join(binding.machineRoot, captured.profileRoot)); removed = true;
  }
  return { assertExcluded, advance, remove, get captured() { return captured; }, get removed() { return removed; } };
}

type ProbeState = ReturnType<typeof probeState>;

function settleProbe({ mutate, parseRow, binding, signupRecoveries }: RegistryOwners, { owner, expectedOwner, assertOwner }: Custody,
  { captured, assertExcluded, removed }: ProbeState, root: string) {
  assertExcluded();
  mutate(document => {
    assertExcluded(document);
    if (removed) {
      return { document: { ...document, roots: document.roots.filter(row => row.directory !== root) }, result: undefined };
    }
    const { native: _native, ...prior } = captured;
    if (owner !== undefined && expectedOwner !== undefined
      && owner.credentialFingerprint !== null && owner.credentialFingerprint !== prior.credentialFingerprint) throw new BrowserRootUnavailableError();
    const row = parseRow({ ...prior, launch: recoverLaunch(captured) });
    if (expectedOwner !== undefined) { row.owner = expectedOwner; row.sessionGeneration = binding.sessionGeneration; }
    return { document: replaceRow(document, captured, row), result: undefined };
  }, assertOwner);
  if (removed && captured.owner.kind === "signup") signupRecoveries.delete(captured.launch.launchId);
}

function retainProbe({ admission, lifetime, path, signupRecoveries }: RegistryOwners, captured: StoppedBrowserRoot, error: unknown): never {
  if (error instanceof BrowserProfileStillClosingError) throw error;
  const failure = hasUnprovedSourceClosure(error) ? error : retainAuthoritySourceClosure([error], { admission, directory: { path, captured, lifetime } });
  if (captured.owner.kind === "signup") {
    const recovery = signupRecoveries.get(captured.launch.launchId);
    recovery?.observeSource(error);
    if (failure !== error && failure instanceof AuthoritySourceClosureUnprovedError) recovery?.retain(failure);
  }
  admission.retainSourceClosure(failure); lifetime.retainSourceClosure(failure);
  retainUnprovedSourceOwners(failure, { admission, directory: { path, captured, lifetime } });
  throw failure;
}

async function withUnusedExclusive<T>(context: RegistryOwners, profileDirectory: string, probe: BrowserProfileProbeOptions,
  { body, owner }: { body: UnusedBody<T>; owner: BrowserRootLaunchInput | undefined }): Promise<T> {
  const root = context.relativeDirectory(profileDirectory), custody = captureOwner(context, owner);
  const state = probeState(context, custody, root, profileDirectory);
  try {
    state.assertExcluded();
    await runNativeBrowserProbe(join(context.binding.machineRoot, state.captured.profileRoot), profileDirectory, probe);
    state.assertExcluded();
    state.advance("observed");
    state.assertExcluded();
    let bodyActive = true, result: T;
    try {
      result = await body(Object.freeze({ assertCurrent: custody.assertOwner, remove() {
        if (!bodyActive) throw new BrowserRootUnavailableError();
        state.remove();
      } }));
    } finally { bodyActive = false; }
    settleProbe(context, custody, state, root);
    return result;
  } catch (error) {
    return retainProbe(context, state.captured, error);
  }
}

export function bindUnused(context: RegistryOwners) {
  return async function withUnused<T>(profileDirectory: string, probe: BrowserProfileProbeOptions, body: UnusedBody<T>, owner?: BrowserRootLaunchInput): Promise<T> {
    context.assertHeld();
    if (profileReservations.has(profileDirectory)) throw new ProfileCustodyUnavailableError();
    profileReservations.add(profileDirectory);
    try { return await withUnusedExclusive(context, profileDirectory, probe, { body, owner }); }
    finally { profileReservations.delete(profileDirectory); }
  };
}
