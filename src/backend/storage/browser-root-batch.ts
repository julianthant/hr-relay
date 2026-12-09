import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BrowserProfileStillClosingError } from "../../workflow-kit/session.js";
import type { RuntimeAdmission } from "./admission/admission.js";
import type { StoppedBrowserRoot, StoppedBrowserRootsDocument } from "./browser-root-contract.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";
import { assertRow, digest, increment, recoverLaunch, type BrowserRegistryDraft } from "./browser-root-rows.js";
import { fileIdentityObservation, sameDirectory } from "./configuration/credential-safe-file.js";
import { fileStatus } from "./file-identity.js";
import { privatePathRejects } from "./private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "./source-closure.js";

export type BrowserRootBatchCore = Readonly<{
  admission: RuntimeAdmission;
  lifetime: Readonly<{ retainSourceClosure(error: unknown): void }>;
  path: string;
  machineRoot: string;
  reservations: Set<string>;
  read(): StoppedBrowserRootsDocument;
  mutate<T>(body: (document: StoppedBrowserRootsDocument) => Readonly<{ document: BrowserRegistryDraft; result: T }>, guard?: () => void): T;
  assertHeld(): void;
  relativeDirectory(value: string): string;
  parseRow(value: unknown): StoppedBrowserRoot;
  probe(profileRoot: string, profileDirectory: string): Promise<void>;
  busy(): Error;
}>;

type Batch = Readonly<{ core: BrowserRootBatchCore; directories: readonly string[]; assertOwner(): void }>;

function privateSource(directory: string) {
  const source = fileStatus(directory, true);
  if (source === undefined || !source.isDirectory() || source.isSymbolicLink() || privatePathRejects(directory, source, "private")) throw new BrowserRootUnavailableError();
  return { device: source.dev, inode: source.ino };
}

function markProbing(batch: Batch, operationId: string): StoppedBrowserRoot[] {
  const { core, directories, assertOwner } = batch;
  return core.mutate(document => {
    assertOwner();
    let roots: readonly StoppedBrowserRoot[] = document.roots, generation = document.nextGeneration;
    const rows: StoppedBrowserRoot[] = [];
    for (const directory of directories) {
      const root = core.relativeDirectory(directory), prior = roots.find(row => row.directory === root), source = privateSource(directory);
      if (prior === undefined || prior.native !== undefined && !sameDirectory(prior.native.source, source)) throw new BrowserRootUnavailableError();
      const row = core.parseRow({ ...prior, native: { operationId, launchId: randomUUID(), generation,
        source: fileIdentityObservation(source), priorLaunchDigest: digest(prior.launch), phase: "probing" } });
      roots = roots.map(entry => entry.directory === root ? row : entry);
      generation = increment(generation); rows.push(row);
    }
    return { document: { ...document, roots, nextGeneration: generation }, result: rows };
  }, assertOwner);
}

function assertExcluded(batch: Batch, captured: readonly StoppedBrowserRoot[], document?: StoppedBrowserRootsDocument): void {
  batch.assertOwner();
  const current = document ?? batch.core.read();
  captured.forEach((row, index) => {
    assertRow(current, row);
    const source = fileStatus(batch.directories[index] ?? "", true);
    if (source === undefined || row.native === undefined || !sameDirectory({ device: source.dev, inode: source.ino }, row.native.source)) throw new BrowserRootUnavailableError();
  });
}

function replaceAll(batch: Batch, captured: readonly StoppedBrowserRoot[], next: (row: StoppedBrowserRoot) => StoppedBrowserRoot): StoppedBrowserRoot[] {
  return batch.core.mutate(document => {
    assertExcluded(batch, captured, document);
    const rows = captured.map(next), replaced = new Map(rows.map(row => [row.directory, row]));
    return { document: { ...document, roots: document.roots.map(row => replaced.get(row.directory) ?? row) }, result: rows };
  }, batch.assertOwner);
}

async function probeCaptured(batch: Batch, captured: readonly StoppedBrowserRoot[]): Promise<void> {
  const { core, directories } = batch;
  assertExcluded(batch, captured);
  for (const [index, row] of captured.entries()) {
    await core.probe(join(core.machineRoot, row.profileRoot), directories[index] ?? "");
    assertExcluded(batch, captured);
  }
  const observed = replaceAll(batch, captured, row => core.parseRow({ ...row, native: { ...row.native, phase: "observed" } }));
  assertExcluded(batch, observed);
  replaceAll(batch, observed, row => {
    const { native: _native, ...prior } = row;
    return core.parseRow({ ...prior, launch: recoverLaunch(row) });
  });
}

function retainFailure(core: BrowserRootBatchCore, captured: readonly StoppedBrowserRoot[], error: unknown): never {
  if (error instanceof BrowserProfileStillClosingError) throw error;
  const directory = { path: core.path, captured, lifetime: core.lifetime };
  const failure = hasUnprovedSourceClosure(error) ? error : retainAuthoritySourceClosure([error], { admission: core.admission, directory });
  core.admission.retainSourceClosure(failure); core.lifetime.retainSourceClosure(failure);
  retainUnprovedSourceOwners(failure, { admission: core.admission, directory });
  throw failure;
}

export async function probeUnusedRoots(core: BrowserRootBatchCore, directories: readonly string[]): Promise<void> {
  if (directories.length === 0) return;
  core.assertHeld();
  if (new Set(directories).size !== directories.length || directories.some(directory => core.reservations.has(directory))) throw core.busy();
  for (const directory of directories) core.reservations.add(directory);
  try {
    const operation = core.admission.browserRegistry.assertBrowserRegistryMaintenance();
    const assertOwner = () => {
      if (core.admission.browserRegistry.assertBrowserRegistryMaintenance() !== operation) throw new BrowserRootUnavailableError();
      core.assertHeld();
    };
    const batch: Batch = { core, directories, assertOwner };
    assertOwner();
    const captured = markProbing(batch, operation.operationId);
    try { await probeCaptured(batch, captured); }
    catch (error) { retainFailure(core, captured, error); }
  } finally { for (const directory of directories) core.reservations.delete(directory); }
}
