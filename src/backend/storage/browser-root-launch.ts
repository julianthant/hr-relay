import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import type { BrowserRootLaunchCallback, BrowserRootLaunchEvent } from "../../rules/sessions/browser-root-transition.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { BrowserRoot, StoppedBrowserRoot } from "./browser-root-contract.js";
import type { BrowserProfileProbeOptions, BrowserRootLaunch, BrowserRootLaunchInput } from "./browser-roots.js";
import { sameDirectory, type DirectoryIdentity } from "./configuration/credential-safe-file.js";
import { fileStatus } from "./file-identity.js";
import type { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "./source-closure.js";

export class BrowserRootUnavailableError extends Error {
  readonly code = "BROWSER_ROOT_UNAVAILABLE";
  constructor(options?: ErrorOptions) { super(ERROR_CATALOG.BROWSER_ROOT_UNAVAILABLE.text, options); this.name = "BrowserRootUnavailableError"; }
}

type Launch = Readonly<{ row: BrowserRoot; input: BrowserRootLaunchInput }>;
type Registry = Readonly<{
  recovery: ReturnType<typeof createBrowserSourceRecovery>;
  assertHeld(): void;
  assertCurrent(): void;
  assertReserved(): void;
  assertRow(): void;
  heldRow(): StoppedBrowserRoot | undefined;
  digest(): string;
  transition(event: BrowserRootLaunchEvent, guard: () => void): void;
  runProbe(probe: BrowserProfileProbeOptions): Promise<void>;
  retain(errors: readonly unknown[]): AuthoritySourceClosureUnprovedError;
}>;
type NativeProof = Readonly<{ probe: BrowserProfileProbeOptions; assertOwner(): void; close(): Promise<void> }>;
const workflowDirectories = new WeakMap<BrowserRootLaunch, () => void>();

export function captureWorkflowHostDirectory(launch: BrowserRootLaunch): void {
  const capture = workflowDirectories.get(launch);
  if (capture === undefined) throw new BrowserRootUnavailableError();
  capture();
}

function observeDirectory(path: string): DirectoryIdentity {
  const status = fileStatus(path, true);
  if (status === undefined || !status.isDirectory() || status.isSymbolicLink()) throw new BrowserRootUnavailableError();
  return { device: status.dev, inode: status.ino };
}

function retainLaunchFailure(registry: Registry, errors: readonly unknown[]): AuthoritySourceClosureUnprovedError {
  const failure = registry.retain(errors);
  registry.recovery.retain(failure);
  return failure;
}

function transitionLaunch(registry: Registry, type: BrowserRootLaunchCallback): void {
  registry.transition({ type }, type === "opened" ? registry.assertCurrent : registry.assertHeld);
}

async function recoverHost(launch: Launch, registry: Registry, proof: NativeProof, directory: DirectoryIdentity | undefined): Promise<void> {
  const assertDirectory = () => {
    proof.assertOwner();
    registry.assertReserved();
    if (directory === undefined || !sameDirectory(observeDirectory(launch.input.profileDirectory), directory)) throw new BrowserRootUnavailableError();
  };
  await registry.recovery.prove(async () => {
    assertDirectory();
    await registry.recovery.recoverSources(async error => { await proof.probe.recoverOwned?.(error, launch.input.profileDirectory, assertDirectory); });
    const assertCurrent = () => { assertDirectory(); registry.assertCurrent(); registry.assertRow(); };
    assertCurrent();
    const priorLaunchDigest = registry.digest();
    try { await proof.close(); }
    catch (error) { throw retainLaunchFailure(registry, [error]); }
    assertCurrent();
    try { await registry.runProbe(proof.probe); }
    catch (error) {
      registry.recovery.observeSource(error);
      throw retainLaunchFailure(registry, [error]);
    }
    assertCurrent();
    registry.transition({ type: "recover", launchDigest: priorLaunchDigest, observation: { phase: "observed", priorLaunchDigest } },
      () => { assertDirectory(); registry.assertCurrent(); });
  });
}

async function recoverSignup(launch: Launch, registry: Registry, proof: NativeProof): Promise<void> {
  proof.assertOwner();
  await registry.recovery.recoverSources(async error => { await proof.probe.recoverOwned?.(error, launch.input.profileDirectory, proof.assertOwner); });
  proof.assertOwner();
  await registry.recovery.prove(async () => {
    proof.assertOwner(); registry.assertHeld();
    const row = registry.heldRow(), captured = launch.row;
    if (row !== undefined && (row.launch.launchId !== captured.launch.launchId || row.launch.generation !== captured.launch.generation
      || canonicalJsonStringify(row.owner) !== canonicalJsonStringify(captured.owner))) throw new BrowserRootUnavailableError();
    await proof.close(); proof.assertOwner();
    if (registry.heldRow() !== undefined) throw new BrowserRootUnavailableError();
  });
}

export function bindBrowserRootLaunch(launch: Launch, registry: Registry): BrowserRootLaunch & Readonly<{ input: BrowserRootLaunchInput }> {
  const { row } = launch;
  let directory: DirectoryIdentity | undefined;
  const captureDirectory = () => {
    const current = observeDirectory(launch.input.profileDirectory);
    if (directory !== undefined && !sameDirectory(current, directory)) throw new BrowserRootUnavailableError();
    directory ??= current;
  };
  const handle = Object.freeze({
    input: Object.freeze(launch.input), launchId: row.launch.launchId, generation: row.launch.generation,
    opened() {
      if (row.owner.kind === "workflow-host") captureDirectory();
      transitionLaunch(registry, "opened");
    },
    closing() { transitionLaunch(registry, "closing"); },
    closed() { transitionLaunch(registry, "closed"); },
    uncertain(error: unknown): never {
      try { transitionLaunch(registry, "uncertain"); }
      catch (publication) { throw retainLaunchFailure(registry, [error, publication]); }
      throw retainLaunchFailure(registry, [error]);
    },
    async recover(probe: BrowserProfileProbeOptions, assertOwner: () => void, close: () => Promise<void>): Promise<void> {
      const proof = { probe, assertOwner, close };
      if (row.owner.kind === "workflow-host") return await recoverHost(launch, registry, proof, directory);
      if (row.owner.kind === "signup") return await recoverSignup(launch, registry, proof);
      throw new BrowserRootUnavailableError();
    },
  });
  if (row.owner.kind === "workflow-host") workflowDirectories.set(handle, () => {
    registry.assertCurrent();
    registry.assertRow();
    registry.assertReserved();
    captureDirectory();
  });
  return handle;
}
