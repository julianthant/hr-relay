import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { profileObservation } from "../../../../src/backend/storage/admission/installation/registry-file-witness.js";
import { requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { WitnessFailureStageSchema, WitnessRegistryRefusalSchema } from "../../../../src/backend/storage/sqlite/witness-write-client.js";
import { scaledMs } from "../../time-scale.js";
import { testProcessImport } from "../../compiled-process.js";
import { ownWorkerChild } from "../owned-child.js";

type Child = Parameters<RuntimeLifetimeLock["share"]>[0];
type Snapshot = (path: string) => { health: string; generation: number; notifications: string; writes: string };

function registryReadBarrier() {
  return `
    fs.openSync = function (path, ...args) {
      if (granted && acquired && !held && path === registry) {
        held = true;
        fs.appendFileSync(events, JSON.stringify({ kind: "barrier", parentReadyBeforeSample: true, reading: true }) + "\\n");
        fs.writeFileSync(marker + ".pending", JSON.stringify({ parentReadyBeforeSample: fs.existsSync(ready), rootSampled: capturedRoot !== undefined,
          rootUnchangedBeforeHold: capturedRoot === signature(lstat(root, { bigint: true })), machineLockAbsent: !fs.existsSync(lock) }));
        fs.renameSync(marker + ".pending", marker);
        const deadline = performance.now() + ${scaledMs(10_000)};
        while (!fs.existsSync(release)) {
          if (performance.now() > deadline) throw new Error("registry-barrier-expired");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        fs.writeFileSync(marker + ".resumed", "");
      }
      return open.call(this, path, ...args);
    };
  `;
}

function readBarrier(barrier: string, registry: string, lock: string) {
  return `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const registry = ${JSON.stringify(registry)};
    const root = ${JSON.stringify(dirname(dirname(registry)))};
    const lock = ${JSON.stringify(lock)};
    const marker = ${JSON.stringify(join(barrier, "registry-reading"))};
    const release = ${JSON.stringify(join(barrier, "registry-release"))}, ready = ${JSON.stringify(join(barrier, "parent-ready"))};
    const events = ${JSON.stringify(join(barrier, "admission-events"))};
    const requestReceipt = ${JSON.stringify(JSON.stringify({ kind: "received", category: "request-admission" }) + "\n")};
    let granted = false, acquired = false, held = false, capturedRoot;
    process.on("message", message => { if (message.kind === "admit") granted = true; });
    const signature = stat => [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    const unlink = fs.unlinkSync, lstat = fs.lstatSync, open = fs.openSync;
    fs.unlinkSync = function (path) {
      const result = unlink.call(this, path);
      if (granted && path === lock) {
        const deadline = performance.now() + ${scaledMs(60_000)};
        while (!fs.existsSync(ready) || !fs.existsSync(events) || !fs.readFileSync(events, "utf8").includes(requestReceipt)) {
          if (performance.now() > deadline) throw new Error("registry-parent-readiness-expired");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        acquired = true;
      }
      return result;
    };
    fs.lstatSync = function (path, options) {
      const result = lstat.call(this, path, options);
      if (acquired && path === root && options?.bigint === true) capturedRoot = signature(result);
      return result;
    };
    ${registryReadBarrier()}
    syncBuiltinESMExports();
  `;
}

function rootMetadata(root: string) {
  const stat = lstatSync(root, { bigint: true });
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function sentKind(message: unknown, selected: string) {
  if (typeof message !== "object" || message === null || !("kind" in message)) return "payload";
  if (message.kind === "runtime-lifetime-lock") return "lock";
  if (message.kind === "admit" && "profileId" in message && message.profileId === selected && Object.keys(message).length === 2) return "grant";
  if (message.kind === "cancel" && Object.keys(message).length === 1) return "cancel";
  return "unexpected";
}

function receivedKind(message: unknown): unknown {
  if (typeof message !== "object" || message === null || !("kind" in message)) return "unexpected";
  if (message.kind === "failed") {
    const stage = WitnessFailureStageSchema.safeParse(Reflect.get(message, "stage"));
    const refusal = WitnessRegistryRefusalSchema.optional().safeParse(Reflect.get(message, "registryRefusal"));
    if (!stage.success || !refusal.success) return "unexpected";
    return { kind: "failed", stage: stage.data, registryRefusal: refusal.data };
  }
  return message.kind === "request-admission" || message.kind === "ready" ? message.kind : "unexpected";
}

function storeSnapshot(store: ReturnType<typeof storeOwner>, snapshot: Snapshot) {
  const files = [join(store.control, `stopped-store-${store.binding.profileId}.pin`),
    join(store.stateRoot, "machine", `stopped-store-${store.binding.profileId}.json`)];
  const path = join(store.stateRoot, "profiles", store.binding.profileId, "state.db");
  return { authority: snapshot(path), witness: JSON.stringify(requireStoreWitness(store, path)), images: files.map(file => readFileSync(file)) };
}

function compareStore(before: ReturnType<typeof storeSnapshot>, store: ReturnType<typeof storeOwner>, snapshot: Snapshot) {
  const after = storeSnapshot(store, snapshot);
  return { healthUnchanged: after.authority.health === before.authority.health,
    generationUnchanged: after.authority.generation === before.authority.generation,
    notificationsUnchanged: after.authority.notifications === before.authority.notifications,
    writesUnchanged: after.authority.writes === before.authority.writes, witnessUnchanged: after.witness === before.witness,
    pinAndImageUnchanged: after.images.every((image, index) => image.equals(before.images[index])),
    witnessLockAbsent: !existsSync(join(store.control, `stopped-store-${store.binding.profileId}.lock`)) };
}

function raceDiagnostics(barrier: string) {
  const errors: unknown[] = [];
  function event(value: object) {
    try { appendFileSync(join(barrier, "admission-events"), JSON.stringify(value) + "\n"); }
    catch (error) { errors.push(error); }
  }
  function record(category: "snapshot" | "note", action: () => void) {
    try { action(); }
    catch (error) {
      errors.push(error);
      event({ kind: "diagnostic-error", category });
    }
  }
  return { errors, event, record };
}

function traceMessages(child: Child, profileId: string, trace: {
  sent: string[]; received: unknown[]; event(value: object): void;
}) {
  const send = child.send.bind(child);
  mock.method(child, "send", (...args: Parameters<Child["send"]>) => {
    const category = sentKind(args[0], profileId);
    trace.sent.push(category);
    trace.event({ kind: "sent", category });
    return send(...args);
  });
  child.on("message", message => {
    const category = receivedKind(message);
    trace.received.push(category);
    trace.event(typeof category === "string" ? { kind: "received", category } : { kind: "received", refusal: category });
  });
}

function closureFailures(result: PromiseSettledResult<void>): unknown[] {
  if (result.status !== "rejected") return [];
  const reason: unknown = result.reason;
  return [reason];
}

function traceAdmission(lifetime: RuntimeLifetimeLock, barrier: string, snapshot: Snapshot, store: ReturnType<typeof storeOwner>) {
  const children: Child[] = [];
  const stops: (() => Promise<void>)[] = [];
  const sent: string[] = [], received: unknown[] = [];
  let owned = 0, closed = 0;
  let before: ReturnType<typeof storeSnapshot> | undefined;
  let observation: object | undefined;
  const { errors, event, record } = raceDiagnostics(barrier);
  const share = lifetime.share.bind(lifetime);
  mock.method(lifetime, "share", (child: Child) => {
    if (child.spawnargs.some(arg => /[/\\]witness-write-worker\.[jt]s$/u.test(arg))) {
      children.push(child);
      stops.push(ownWorkerChild(child));
      traceMessages(child, store.binding.profileId, { sent, received, event });
      child.once("close", (code, signal) => {
        let comparison: ReturnType<typeof compareStore> | undefined;
        record("snapshot", () => {
          comparison = before === undefined ? undefined : compareStore(before, store, snapshot);
          observation = { exit: { code, signal }, ...(comparison ?? { snapshotMissing: true }) };
        });
        event({ kind: "close", cleanExit: code === 0, noSignal: signal === null, snapshotCompared: comparison !== undefined, ...comparison });
      });
    }
    return share(child);
  });
  const observe = lifetime.observeOwnedChildClosure.bind(lifetime), assertClosed = lifetime.assertOwnedChildClosed.bind(lifetime);
  mock.method(lifetime, "observeOwnedChildClosure", (child: Child) => {
    if (children.includes(child)) owned++;
    return observe(child);
  });
  mock.method(lifetime, "assertOwnedChildClosed", (child: Child) => {
    if (children.includes(child)) closed++;
    return assertClosed(child);
  });
  return {
    record,
    capture() { record("snapshot", () => { before = storeSnapshot(store, snapshot); }); },
    async close() {
      try {
        const closures = await Promise.allSettled(stops.map(stop => stop()));
        const failures = [...errors, ...closures.flatMap(closureFailures)];
        writeFileSync(join(barrier, "admission-closed"), JSON.stringify({ helpers: children.length, owned, closed, sent, received, ...observation }));
        if (failures.length > 0) throw new AggregateError(failures, "shutdown-note-race-observation-failed");
      } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
      }
    },
  };
}

function observeShutdownNote(machine: RuntimeAdmission, barrier: string,
  context: { control: string; locator: Parameters<typeof profileObservation>[1] }, trace: ReturnType<typeof traceAdmission>) {
  const { control } = context;
  trace.record("note", () => {
    const before = profileObservation(control, context.locator);
    const members = readdirSync(machine.stateRoot).sort(), metadata = rootMetadata(machine.stateRoot);
    const noteAbsent = !existsSync(join(machine.stateRoot, "shutdown-backup.pending.json"));
    setImmediate(() => trace.record("note", () => {
      const marker = join(barrier, "note-observed");
      writeFileSync(marker + ".pending", JSON.stringify({
        rootMembershipChanged: JSON.stringify(readdirSync(machine.stateRoot).sort()) !== JSON.stringify(members),
        onlyShutdownNoteAdded: noteAbsent && JSON.stringify(readdirSync(machine.stateRoot).sort())
          === JSON.stringify([...members, "shutdown-backup.pending.json"].sort()),
        rootMetadataChanged: rootMetadata(machine.stateRoot) !== metadata,
        registryUnchanged: profileObservation(control, context.locator) === before,
        publicationAbsent: !existsSync(join(control, "profile-publication.json")),
        shutdownNotePublished: existsSync(join(machine.stateRoot, "shutdown-backup.pending.json")),
        reading: existsSync(join(barrier, "registry-reading")) && !existsSync(join(barrier, "registry-reading.resumed")),
      }));
      renameSync(marker + ".pending", marker);
    }));
  });
}

export function installShutdownNoteRace(machine: RuntimeAdmission, lifetime: RuntimeLifetimeLock, barrier: string, snapshot: Snapshot) {
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("shutdown-note-race-installation-required");
  const control = join(context.workspace, ".tracker", "control");
  const registry = join(machine.stateRoot, "machine", "profiles.json");
  const profileId = machine.readProfileRegistry().activeProfileId;
  if (profileId === null) throw new Error("shutdown-note-race-profile-required");
  const trace = traceAdmission(lifetime, barrier, snapshot, storeOwner(machine, profileId));
  const loaderIndex = process.execArgv.indexOf("--import") + 1;
  if (loaderIndex === 0) throw new Error("shutdown-note-race-loader-required");
  const inherited = process.execArgv[loaderIndex];
  const loader = pathToFileURL(join(barrier, "witness-loader.mjs"));
  const preload = `data:text/javascript,${encodeURIComponent(readBarrier(barrier, registry, join(control, ".installation-mutation.lock")))}`;
  writeFileSync(loader, `
    import ${JSON.stringify(import.meta.resolve(testProcessImport()))};
    if (/[/\\\\]witness-write-worker\\.[jt]s$/.test(process.argv[1] ?? "")) await import(${JSON.stringify(preload)});
  `);
  process.execArgv[loaderIndex] = loader.href;
  process.once("SIGINT", () => {
    trace.capture();
    observeShutdownNote(machine, barrier, { control, locator: context.locator }, trace);
  });
  return { async close() {
    try { await trace.close(); }
    finally { process.execArgv[loaderIndex] = inherited; }
  } };
}
