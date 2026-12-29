import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { profileObservation } from "../../../../src/backend/storage/admission/installation/registry-file-witness.js";
import { requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { readMetaRow } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { WitnessFailureStageSchema, WitnessRegistryRefusalSchema } from "../../../../src/backend/storage/sqlite/witness-write-client.js";
import { testProcessImport } from "../../compiled-process.js";
import { ownWorkerChild } from "../owned-child.js";

type Child = Parameters<RuntimeLifetimeLock["share"]>[0];

function readBarrier(barrier: string, registry: string, lock: string) {
  return `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const registry = ${JSON.stringify(registry)};
    const root = ${JSON.stringify(dirname(dirname(registry)))};
    const lock = ${JSON.stringify(lock)};
    const marker = ${JSON.stringify(join(barrier, "registry-reading"))};
    const release = ${JSON.stringify(join(barrier, "registry-release"))};
    let granted = false, acquired = false, held = false, capturedRoot;
    process.on("message", message => { if (message.kind === "admit") granted = true; });
    const signature = stat => [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    const unlink = fs.unlinkSync, lstat = fs.lstatSync, open = fs.openSync;
    fs.unlinkSync = function (path) {
      const result = unlink.call(this, path);
      if (granted && path === lock) acquired = true;
      return result;
    };
    fs.lstatSync = function (path, options) {
      const result = lstat.call(this, path, options);
      if (acquired && path === root && options?.bigint === true) capturedRoot = signature(result);
      return result;
    };
    fs.openSync = function (path, ...args) {
      if (granted && acquired && !held && path === registry) {
        held = true;
        fs.writeFileSync(marker, JSON.stringify({ rootSampled: capturedRoot !== undefined,
          rootUnchangedBeforeHold: capturedRoot === signature(lstat(root, { bigint: true })), machineLockAbsent: !fs.existsSync(lock) }));
        const deadline = performance.now() + 10000;
        while (!fs.existsSync(release)) {
          if (performance.now() > deadline) throw new Error("registry-barrier-expired");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        fs.writeFileSync(marker + ".resumed", "");
      }
      return open.call(this, path, ...args);
    };
    syncBuiltinESMExports();
  `;
}

function authoritySnapshot(path: string) {
  using database = new DatabaseSync(path, { readOnly: true });
  const rows = (table: string) => JSON.stringify(database.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  return { health: rows("notification_states"), generation: readMetaRow(database).authority_generation,
    notifications: rows("notifications"), writes: [rows("write_intents"), rows("write_attempts")].join("\n") };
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
  if (message.kind === "failed") return {
    kind: "failed", stage: WitnessFailureStageSchema.parse(Reflect.get(message, "stage")),
    registryRefusal: WitnessRegistryRefusalSchema.optional().parse(Reflect.get(message, "registryRefusal")),
  };
  return message.kind === "request-admission" || message.kind === "ready" ? message.kind : "unexpected";
}

function storeSnapshot(store: ReturnType<typeof storeOwner>, path: string) {
  const files = [join(store.control, `stopped-store-${store.binding.profileId}.pin`),
    join(store.stateRoot, "machine", `stopped-store-${store.binding.profileId}.json`)];
  return { authority: authoritySnapshot(path), witness: JSON.stringify(requireStoreWitness(store, path)), images: files.map(file => readFileSync(file)) };
}

function compareStore(before: ReturnType<typeof storeSnapshot>, store: ReturnType<typeof storeOwner>, path: string) {
  const after = storeSnapshot(store, path);
  return { healthUnchanged: after.authority.health === before.authority.health,
    generationUnchanged: after.authority.generation === before.authority.generation,
    notificationsUnchanged: after.authority.notifications === before.authority.notifications,
    writesUnchanged: after.authority.writes === before.authority.writes, witnessUnchanged: after.witness === before.witness,
    pinAndImageUnchanged: after.images.every((image, index) => image.equals(before.images[index])),
    witnessLockAbsent: !existsSync(join(store.control, `stopped-store-${store.binding.profileId}.lock`)) };
}

function traceAdmission(lifetime: RuntimeLifetimeLock, barrier: string, path: string, store: ReturnType<typeof storeOwner>) {
  const children: Child[] = [];
  const stops: (() => Promise<void>)[] = [];
  const sent: string[] = [], received: unknown[] = [];
  let owned = 0, closed = 0;
  let before: ReturnType<typeof storeSnapshot> | undefined;
  let observation: object | undefined;
  const share = lifetime.share.bind(lifetime);
  mock.method(lifetime, "share", (child: Child) => {
    if (child.spawnargs.some(arg => /[/\\]witness-write-worker\.[jt]s$/u.test(arg))) {
      children.push(child);
      stops.push(ownWorkerChild(child));
      const send = child.send.bind(child);
      mock.method(child, "send", (...args: Parameters<Child["send"]>) => {
        sent.push(sentKind(args[0], store.binding.profileId));
        return send(...args);
      });
      child.on("message", message => { received.push(receivedKind(message)); });
      child.once("close", (code, signal) => {
        observation = { exit: { code, signal }, ...(before === undefined ? { snapshotMissing: true } : compareStore(before, store, path)) };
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
    capture() { before = storeSnapshot(store, path); },
    async close() {
      try {
        const closures = await Promise.allSettled(stops.map(stop => stop()));
        const failures = closures.flatMap(result => result.status === "rejected" ? [result.reason] : []);
        if (failures.length > 0) throw new AggregateError(failures, "shutdown-note-race-child-closure-unconfirmed");
        writeFileSync(join(barrier, "admission-closed"), JSON.stringify({ helpers: children.length, owned, closed, sent, received, ...observation }));
      } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
      }
    },
  };
}

export function installShutdownNoteRace(machine: RuntimeAdmission, lifetime: RuntimeLifetimeLock, barrier: string) {
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("shutdown-note-race-installation-required");
  const control = join(context.workspace, ".tracker", "control");
  const registry = join(machine.stateRoot, "machine", "profiles.json");
  const profileId = machine.readProfileRegistry().activeProfileId;
  if (profileId === null) throw new Error("shutdown-note-race-profile-required");
  const store = storeOwner(machine, profileId), path = join(machine.stateRoot, "profiles", profileId, "state.db");
  const trace = traceAdmission(lifetime, barrier, path, store);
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
    const before = profileObservation(control, context.locator);
    const members = readdirSync(machine.stateRoot).sort(), metadata = rootMetadata(machine.stateRoot);
    const noteAbsent = !existsSync(join(machine.stateRoot, "shutdown-backup.pending.json"));
    setImmediate(() => {
      writeFileSync(join(barrier, "note-observed"), JSON.stringify({
        rootMembershipChanged: JSON.stringify(readdirSync(machine.stateRoot).sort()) !== JSON.stringify(members),
        onlyShutdownNoteAdded: noteAbsent && JSON.stringify(readdirSync(machine.stateRoot).sort())
          === JSON.stringify([...members, "shutdown-backup.pending.json"].sort()),
        rootMetadataChanged: rootMetadata(machine.stateRoot) !== metadata,
        registryUnchanged: profileObservation(control, context.locator) === before,
        publicationAbsent: !existsSync(join(control, "profile-publication.json")),
        shutdownNotePublished: existsSync(join(machine.stateRoot, "shutdown-backup.pending.json")),
        reading: existsSync(join(barrier, "registry-reading")) && !existsSync(join(barrier, "registry-reading.resumed")),
      }));
    });
  });
  return { async close() {
    try { await trace.close(); }
    finally { process.execArgv[loaderIndex] = inherited; }
  } };
}
