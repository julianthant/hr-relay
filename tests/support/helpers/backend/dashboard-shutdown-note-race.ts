import { appendFileSync, existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { mock } from "node:test";
import { z } from "zod";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { profileObservation } from "../../../../src/backend/storage/admission/installation/registry-file-witness.js";
import { storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { WitnessFailureStageSchema, WitnessRegistryRefusalSchema } from "../../../../src/backend/storage/sqlite/witness-write-client.js";
import { storeSnapshot, shutdownPublications, type ShutdownSnapshot as Snapshot } from "./shutdown-store-image.js";
import { scaledMs } from "../../time-scale.js";
import { installShutdownHelperObserver } from "./shutdown-helper-loader.js";
import { ownWorkerChild } from "../owned-child.js";
import { shutdownRootObservation, shutdownRootChanges } from "./dashboard-shutdown-root-observation.js";

type Child = Parameters<RuntimeLifetimeLock["share"]>[0];
type ParentObserver = <Image>(capture: () => Image) => { start(): void; finish(): { transactions: readonly unknown[]; workerSpawns: number } };

function registryReadBarrier() {
  return `
    fs.openSync = function (path, ...args) {
      if (granted && acquired && !held && path === registry) {
        held = true;
        fs.appendFileSync(events, JSON.stringify({ kind: "barrier", parentReadyBeforeSample: true, reading: true }) + "\\n");
        fs.writeFileSync(marker + ".root", JSON.stringify({ members: fs.readdirSync(root).sort(), metadata: capturedRoot }));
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

function compareStore(before: ReturnType<typeof storeSnapshot>, after: ReturnType<typeof storeSnapshot>, store: ReturnType<typeof storeOwner>) {
  return { healthUnchanged: after.authority.health === before.authority.health,
    generationUnchanged: after.authority.generation === before.authority.generation,
    notificationsUnchanged: after.authority.notifications === before.authority.notifications,
    writesUnchanged: after.authority.writes === before.authority.writes, witnessUnchanged: after.witness === before.witness,
    pinAndImageUnchanged: after.images.every((image, index) => image === before.images[index]),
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

function traceOwnership(lifetime: RuntimeLifetimeLock, children: Child[]) {
  let owned = 0, closed = 0;
  const observe = lifetime.observeOwnedChildClosure.bind(lifetime), assertClosed = lifetime.assertOwnedChildClosed.bind(lifetime);
  mock.method(lifetime, "observeOwnedChildClosure", (child: Child) => {
    if (children.includes(child)) owned++;
    return observe(child);
  });
  mock.method(lifetime, "assertOwnedChildClosed", (child: Child) => {
    if (children.includes(child)) closed++;
    return assertClosed(child);
  });
  return { owned: () => owned, closed: () => closed };
}

function traceAdmission(lifetime: RuntimeLifetimeLock, barrier: string,
  input: { snapshot: Snapshot; observeParent: ParentObserver }, store: ReturnType<typeof storeOwner>) {
  const { snapshot } = input;
  const children: Child[] = [];
  const stops: (() => Promise<void>)[] = [];
  const sent: string[] = [], received: unknown[] = [];
  const ownership = traceOwnership(lifetime, children);
  let before: ReturnType<typeof storeSnapshot> | undefined;
  let observation: object | undefined;
  const { errors, event, record } = raceDiagnostics(barrier);
  const parent = input.observeParent(() => storeSnapshot(store, snapshot));
  const share = lifetime.share.bind(lifetime);
  mock.method(lifetime, "share", (child: Child) => {
    if (child.spawnargs.some(arg => /[/\\]witness-write-worker\.[jt]s$/u.test(arg))) {
      children.push(child);
      stops.push(ownWorkerChild(child));
      traceMessages(child, store.binding.profileId, { sent, received, event });
      child.once("close", (code, signal) => {
        let comparison: ReturnType<typeof compareStore> | undefined;
        record("snapshot", () => {
          const after = storeSnapshot(store, snapshot);
          writeFileSync(join(barrier, "parent-commit-evidence"), JSON.stringify({ before, after, ...parent.finish(),
            expectedPublications: before === undefined ? [] : shutdownPublications(store, before.witness, after.witness) }));
          comparison = before === undefined ? undefined : compareStore(before, after, store);
          observation = { exit: { code, signal }, ...(comparison ?? { snapshotMissing: true }) };
        });
        event({ kind: "close", cleanExit: code === 0, noSignal: signal === null, snapshotCompared: comparison !== undefined, ...comparison });
      });
    }
    return share(child);
  });
  return { record,
    capture() { record("snapshot", () => {
      before = storeSnapshot(store, snapshot);
      parent.start();
    }); },
    async close() {
      try {
        const closures = await Promise.allSettled(stops.map(stop => stop()));
        const failures = [...errors, ...closures.flatMap(closureFailures)];
        writeFileSync(join(barrier, "admission-closed"), JSON.stringify({ helpers: children.length, owned: ownership.owned(),
          closed: ownership.closed(), sent, received, ...observation }));
        if (failures.length > 0) throw new AggregateError(failures, "shutdown-note-race-observation-failed");
      } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
      }
    },
  };
}

function stageAbsent(path: string) {
  return !existsSync(path + ".stage");
}

function observeShutdownNote(machine: RuntimeAdmission, barrier: string,
  context: { control: string; profileId: string; locator: Parameters<typeof profileObservation>[1] }, trace: ReturnType<typeof traceAdmission>) {
  const { control } = context;
  trace.record("note", () => {
    const before = profileObservation(control, context.locator);
    const root = shutdownRootObservation(machine.stateRoot);
    const note = join(control, "shutdown-backup.pending.json"), noteAbsent = !existsSync(note);
    const historical = [machine.stateRoot, join(machine.stateRoot, "profiles", context.profileId)]
      .map(directory => join(directory, "shutdown-backup.pending.json"));
    const absent = historical.map(path => !existsSync(path));
    setImmediate(() => trace.record("note", () => {
      const marker = join(barrier, "note-observed");
      const after = shutdownRootObservation(machine.stateRoot);
      const read = shutdownRootChanges(JSON.parse(readFileSync(join(barrier, "registry-reading.root"), "utf8")), after);
      const file = lstatSync(note, { throwIfNoEntry: false });
      writeFileSync(marker + ".pending", JSON.stringify({
        ...shutdownRootChanges(root, after),
        readRootMembershipChanged: read.rootMembershipChanged, readRootMetadataChanged: read.rootMetadataChanged,
        historicalRootNoteAbsent: absent[0] && !existsSync(historical[0]),
        historicalProfileNoteAbsent: absent[1] && !existsSync(historical[1]),
        pendingStageAbsent: [note, ...historical].every(stageAbsent),
        registryUnchanged: profileObservation(control, context.locator) === before,
        publicationAbsent: !existsSync(join(control, "profile-publication.json")),
        shutdownNotePublished: noteAbsent && file?.isFile() === true && (process.platform === "win32" || (file.mode & 0o777) === 0o600)
          && z.strictObject({ people: z.tuple([z.literal(context.profileId)]), stopping: z.literal(true) })
            .safeParse(JSON.parse(readFileSync(note, "utf8"))).success,
        reading: existsSync(join(barrier, "registry-reading")) && !existsSync(join(barrier, "registry-reading.resumed")),
      }));
      renameSync(marker + ".pending", marker);
    }));
  });
}

export function installShutdownNoteRace(machine: RuntimeAdmission, lifetime: RuntimeLifetimeLock, barrier: string,
  input: { snapshot: Snapshot; observeParent: ParentObserver }) {
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("shutdown-note-race-installation-required");
  const control = join(context.workspace, ".tracker", "control");
  const registry = join(machine.stateRoot, "machine", "profiles.json");
  const profileId = machine.readProfileRegistry().activeProfileId;
  if (profileId === null) throw new Error("shutdown-note-race-profile-required");
  const trace = traceAdmission(lifetime, barrier, input, storeOwner(machine, profileId));
  const preload = `data:text/javascript,${encodeURIComponent(readBarrier(barrier, registry, join(control, ".installation-mutation.lock")))}`;
  const loader = installShutdownHelperObserver(barrier, `await import(${JSON.stringify(preload)});`);
  process.once("SIGINT", () => {
    trace.capture();
    observeShutdownNote(machine, barrier, { control, profileId, locator: context.locator }, trace);
  });
  return { async close() {
    try { await trace.close(); }
    finally { loader[Symbol.dispose](); }
  } };
}
