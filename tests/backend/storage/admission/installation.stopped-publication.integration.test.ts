import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import nativeFs, { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { CanonicalCredentialHeadSchema, eraseCanonicalDraftCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import * as processClosure from "../../../../src/backend/storage/maintenance/process-closure.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { SignUpOperationSchema } from "../../../../src/models/profiles/profile.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { stoppedLoginStore } from "../../../support/fixtures/storage/stopped-login.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
const write = (path: string, value: unknown) => writeFileSync(path, canonicalJsonStringify(value), { mode: 0o600 });
const read = (path: string) => z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(path, "utf8")));
async function cold(pending = false) {
  const f = await createBoundProfileFixture(pending ? { pending: "storage" } : {});
  onTestFinished(() => f.close());
  const root = f.machine.stateRoot;
  if (!pending) {
    AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 1000, migrationOwner: "stopped-publication" }, { clock: systemClock }).close();
    const census = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
    onTestFinished(() => census.mockRestore());
  }
  await f.closeController();
  const paths = stoppedLoginStore(root, f.workspace);
  const control = dirname(paths.witness), intent = join(control, "profile-publication.json");
  const start = async (inspect = false, convert = false) => {
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    try {
      const machine = convert
        ? await RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, lifetime, { convertPredecessor: true })
        : RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, lifetime);
      try { if (inspect) machine.machine.readStartupProfileIds(); } finally { machine.release(); }
    } finally { await lifetime.close(); }
  };
  return { ...paths, originalDocument: paths.prior, start, convert: (inspect = false) => start(inspect, true), publication: intent,
    prior: read(paths.witness), document: read(paths.registry), source: f.path,
    backups: join(f.stateRoot, "backups", "authority") };
}
function storeEvidence(f: Awaited<ReturnType<typeof cold>>) {
  const control = dirname(f.witness);
  return f.current.profiles.map(({ profileId }) => {
    const name = `stopped-store-${profileId}`, enrolled = join(control, name + ".enrolled");
    return { profileId, enrolled, files: [join(f.machine, name + ".json"), join(control, name + ".pin"), enrolled] };
  });
}
it.each(["initial", "document", "witness", "foreign", "lost enrollment"] as const)(
  "enrolls a never-enrolled marker 10 store only after validating a %s registry publication", async boundary => {
    const f = await cold(), stores = storeEvidence(f), files = stores.flatMap(store => store.files);
    const document = { ...f.document, revision: f.current.revision + 1 };
    write(f.publication, { schemaVersion: 1, kind: "profile", installationId: boundary === "foreign" ? randomUUID() : f.current.installationId,
      prior: f.prior, document });
    if (boundary === "document" || boundary === "witness") write(f.registry, document);
    if (boundary === "witness") write(f.witness, { ...f.prior, revision: document.revision, digest: digest(document) });
    assert.ok(files.length);
    files.forEach(path => rmSync(path, { force: true }));
    if (boundary === "lost enrollment") stores.forEach(store => writeFileSync(store.enrolled, store.profileId, { mode: 0o600 }));
    const controls = [f.registry, f.witness, f.publication, f.marker], evidence = controls.map(path => readFileSync(path));
    if (boundary === "foreign" || boundary === "lost enrollment") {
      await assert.rejects(f.convert(), boundary === "foreign" ? /profile-registry-publication-conflict/u : /stopped-store-witness-missing/u);
      assert.deepEqual(controls.map(path => readFileSync(path)), evidence);
      assert.ok(files.every(path => existsSync(path) === (boundary === "lost enrollment" && path.endsWith(".enrolled"))));
      assert.equal(existsSync(f.intent), false);
      return;
    }
    await assert.rejects(f.start(), /profile-login-upgrade-verified-authority-backup-required/u);
    assert.deepEqual(controls.map(path => readFileSync(path)), evidence);
    assert.ok(files.every(path => !existsSync(path)));
    await f.convert();
    assert.ok(files.every(path => existsSync(path)));
    assert.equal(existsSync(f.publication), false);
    assert.deepEqual(read(f.registry), { ...f.current, revision: document.revision });
    assert.deepEqual(read(f.marker), { schemaVersion: 11 });
    const once = readFileSync(f.witness);
    await f.start();
    assert.deepEqual(readFileSync(f.witness), once);
    assert.ok(files.every(path => existsSync(path)));
  });

it.each(["intent", "marker"] as const)("refuses cold replay after %s publication when the stopped database file is replaced", async target => {
  const f = await cold(), replace = privatePath.replacePrivateFile;
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, path) => {
    replace(source, path);
    if (path === f[target]) throw new Error("synthetic replay stop");
  });
  try { await assert.rejects(f.convert(), /synthetic replay stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(f.intent));
  const bytes = readFileSync(f.source), copy = f.source + ".replacement";
  writeFileSync(copy, bytes, { mode: statSync(f.source).mode & 0o777 });
  renameSync(copy, f.source);
  const snapshot = () => [f.registry, f.witness, f.marker, f.intent].map(path => readFileSync(path));
  const before = snapshot();
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.convert(), /profile-login-upgrade-backup-source-mismatch/u);
    assert.deepEqual(snapshot(), before);
  }
  assert.deepEqual(readFileSync(f.source), bytes);
});

it("holds final custody when a split backup log changes in place after the login stage sync", async () => {
  const f = await cold(), sync = privatePath.fsyncPath, stage = join(dirname(f.intent), ".login-removal.stage");
  let changed: string | undefined;
  const mutate = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
    sync(path, mode);
    if (path !== stage || changed !== undefined) return;
    changed = readdirSync(f.backups).map(name => join(f.backups, name)).find(name => name.endsWith(".timeline.db"));
    assert.ok(changed);
    const bytes = readFileSync(changed), last = bytes.length - 1;
    bytes.writeUInt8(bytes.readUInt8(last) ^ 1, last);
    writeFileSync(changed, bytes);
  });
  try { await assert.rejects(f.convert(), /profile-login-upgrade-verified-authority-backup-required/u); } finally { mutate.mockRestore(); }
  assert.ok(changed);
  const snapshot = () => [f.registry, f.witness, f.marker, stage].map(path => readFileSync(path));
  const before = snapshot();
  assert.deepEqual(read(f.marker), { schemaVersion: 10 });
  assert.equal(existsSync(f.intent), false);
  await assert.rejects(f.convert(), /authority-backup-snapshot-digest-mismatch|backup-log-file|profile-login-upgrade-verified-authority-backup-required/u);
  assert.deepEqual(snapshot(), before);
  assert.equal(existsSync(f.intent), false);
});

it.each([["backup", "timeline.db"], ["backup", "dashboard.db"], ["stage", "timeline.db"], ["marker", "dashboard.db-wal"]] as const)("holds a changed live split log image at the %s boundary (%s)", async (boundary, member) => {
  const f = await cold(), sync = privatePath.fsyncPath, rename = nativeFs.renameSync;
  const stage = join(dirname(f.intent), ".login-removal.stage"), log = join(dirname(f.source), member);
  const mutate = vi.fn(() => {
    if (boundary === "marker") writeFileSync(log, "synthetic WAL", { flag: "wx", mode: 0o600 });
    else {
      const bytes = readFileSync(log), last = bytes.length - 1;
      bytes.writeUInt8(bytes.readUInt8(last) ^ 1, last);
      writeFileSync(log, bytes);
    }
  });
  const afterSync = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
    sync(path, mode);
    if (boundary === "stage" && path === stage) mutate();
  });
  const afterRename = vi.spyOn(nativeFs, "renameSync").mockImplementation((source, path) => {
    rename(source, path);
    if (boundary === "marker" && path === f.marker
      || boundary === "backup" && dirname(String(path)) === f.backups && String(source).endsWith(".manifest.json.tmp")) mutate();
  });
  syncBuiltinESMExports();
  try { await assert.rejects(f.convert(), /profile-login-upgrade-backup-source-mismatch/u); } finally {
    afterSync.mockRestore();
    afterRename.mockRestore();
    syncBuiltinESMExports();
  }
  assert.equal(mutate.mock.calls.length, 1);
  assert.deepEqual(read(f.marker), { schemaVersion: boundary === "marker" ? 11 : 10 });
  assert.equal(existsSync(f.intent), boundary === "marker");
  assert.equal(existsSync(stage), boundary === "stage");
  if (boundary === "backup") return assert.deepEqual([read(f.registry), read(f.witness)], [f.document, f.prior]);
  const snapshot = () => [f.registry, f.witness, f.marker, f.intent, stage, log].map(path => existsSync(path) ? readFileSync(path) : undefined);
  const before = snapshot();
  await assert.rejects(f.convert(), /profile-login-upgrade-backup-source-mismatch/u);
  assert.deepEqual(snapshot(), before);
});

it.each(["initial", "document", "witness", "foreign"] as const)("checks marker 10 registry publication at the %s boundary on cold start", async boundary => {
  const f = await cold();
  const document = { ...f.document, revision: f.current.revision + 1 };
  const intent = { schemaVersion: 1, kind: "profile", installationId: boundary === "foreign" ? randomUUID() : f.current.installationId,
    prior: f.prior, document };
  write(f.publication, intent);
  if (boundary !== "initial") write(f.registry, document);
  if (boundary === "witness") write(f.witness, { ...f.prior, revision: document.revision, digest: digest(document) });
  if (boundary === "foreign") {
    await assert.rejects(f.start(), /profile-registry-publication-conflict/u);
    assert.deepEqual(read(f.publication), intent);
    assert.deepEqual(read(f.witness), f.prior);
    assert.deepEqual(read(f.registry), document);
    assert.equal(existsSync(f.intent), false);
    return;
  }
  const evidence = [f.registry, f.witness, f.publication].map(path => readFileSync(path));
  await assert.rejects(f.start(), /profile-login-upgrade-verified-authority-backup-required/u);
  assert.deepEqual([f.registry, f.witness, f.publication].map(path => readFileSync(path)), evidence);
  await f.convert();
  assert.ok(readdirSync(f.backups).some(name => name.endsWith(".manifest.json")));
  assert.equal(existsSync(f.publication), false);
  assert.deepEqual(read(f.registry), { ...f.current, revision: document.revision });
  const once = readFileSync(f.witness);
  await f.start();
  assert.deepEqual(readFileSync(f.witness), once);
});

it.each(["profile-pepper", "profile-verifiers.json"] as const)("cold-resumes after retiring %s following a marker 10 publication", async retired => {
  const f = await cold(), sync = privatePath.fsyncPath;
  const document = { ...f.document, revision: f.current.revision + 1 };
  write(f.publication, { schemaVersion: 1, kind: "profile", installationId: f.current.installationId, prior: f.prior, document });
  write(f.registry, document);
  const pepper = readFileSync(join(f.machine, "profile-pepper"));
  const stop = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
    sync(path, mode);
    if (path === f.machine && !existsSync(join(f.machine, retired))) throw new Error("synthetic retirement stop");
  });
  try { await assert.rejects(f.convert(), /synthetic retirement stop/u); } finally { stop.mockRestore(); }
  assert.ok(existsSync(f.intent));
  assert.ok(existsSync(f.publication));
  assert.deepEqual(read(f.marker), { schemaVersion: 10 });
  await f.convert();
  assert.deepEqual(read(f.marker), { schemaVersion: 11 });
  assert.equal(existsSync(f.intent), false);
  assert.ok(readFileSync(join(f.machine, "authority-seal-key")).equals(pepper));
  for (const name of ["profile-pepper", "profile-verifiers.json"]) assert.equal(existsSync(join(f.machine, name)), false);
});

it.each(["unproved prior", "changed registration"] as const)("holds a registered marker 10 publication with %s", async fault => {
  const f = await cold();
  const profiles = f.originalDocument.profiles.map(row => ({ ...row, registration: { ...row.registration, commandId: randomUUID() } }));
  const document = { ...f.originalDocument, profiles, revision: f.current.revision + 1 };
  const prior = read(f.witness);
  write(f.publication, { schemaVersion: 1, kind: "profile", installationId: f.current.installationId, prior, document });
  if (fault === "unproved prior") write(f.registry, document);
  const files = [f.publication, f.registry, f.witness, f.marker];
  const before = files.map(path => readFileSync(path));
  const reason = fault === "unproved prior" ? /profile-login-upgrade-prior-registration-unproved/u : /profile-login-upgrade-registration-proof-required/u;
  await assert.rejects(f.convert(), reason);
  assert.deepEqual(files.map(path => readFileSync(path)), before);
  assert.equal(existsSync(f.intent), false);
});

it.each(["write", "delete"] as const)("preserves a registered terminal logout across a pending %s journal", async kind => {
  const f = await cold();
  const profile = f.originalDocument.profiles[0];
  assert.ok(profile);
  const operation = { schemaVersion: 3, kind: "logout", phase: "complete", operationId: randomUUID(), profileId: profile.profileId,
    at: profile.createdAt, sessionGeneration: f.current.sessionGeneration, source: { database: { device: 1, inode: 1 } } };
  const directory = join(f.machine, "operations"), path = join(directory, operation.operationId + ".json");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  write(path, operation);
  const prior = { ...f.prior, operations: [{ operationId: operation.operationId, digest: digest(operation) }] };
  write(f.witness, prior);
  write(f.publication, { schemaVersion: 1, kind: "profile", installationId: f.current.installationId, prior, document: f.document,
    operation: kind === "write" ? { kind, operation } : { kind, operationId: operation.operationId } });
  const bytes = readFileSync(path);
  if (kind === "delete") {
    await assert.rejects(f.convert(), /profile-login-upgrade-prior-operation-unproved/u);
    assert.equal(existsSync(f.publication), true);
    assert.deepEqual(read(f.witness), prior);
  } else {
    await f.convert();
    assert.equal(existsSync(f.publication), false);
    assert.deepEqual(read(f.witness).operations, prior.operations);
  }
  assert.deepEqual(readFileSync(path), bytes);
});

it.each(["changed bytes", "replaced file", "hard link", "missing journal", "missing backup"] as const)(
  "refuses registered marker 10 replay with %s before settling the prior publication", async fault => {
    const f = await cold(), replace = privatePath.replacePrivateFile;
    const document = { ...f.document, revision: f.current.revision + 1 };
    write(f.publication, { schemaVersion: 1, kind: "profile", installationId: f.current.installationId, prior: read(f.witness), document });
    const evidence = [f.registry, f.witness, f.marker].map(path => readFileSync(path));
    const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, path) => {
      replace(source, path);
      if (path === f.intent) throw new Error("synthetic bound journal stop");
    });
    try { await assert.rejects(f.convert(), /synthetic bound journal stop/u); } finally { stop.mockRestore(); }
    assert.deepEqual([f.registry, f.witness, f.marker].map(path => readFileSync(path)), evidence);
    const bytes = readFileSync(f.publication);
    if (fault === "changed bytes") writeFileSync(f.publication, Buffer.concat([bytes, Buffer.from("\n")]));
    if (fault === "replaced file") {
      renameSync(f.publication, f.publication + ".previous");
      writeFileSync(f.publication, bytes, { mode: 0o600 });
    }
    if (fault === "hard link") linkSync(f.publication, f.publication + ".alias");
    if (fault === "missing journal") rmSync(f.publication);
    if (fault === "missing backup") {
      const manifest = readdirSync(f.backups).find(name => name.endsWith(".manifest.json"));
      assert.ok(manifest);
      rmSync(join(f.backups, manifest));
    }
    const snapshot = () => [f.registry, f.witness, f.marker, f.intent, f.publication].map(path => existsSync(path) ? readFileSync(path) : undefined);
    const before = snapshot();
    const reasons = {
      "changed bytes": /profile-login-upgrade-publication-changed/u,
      "replaced file": /profile-login-upgrade-publication-changed/u,
      "hard link": /directory-integrity/u,
      "missing journal": /profile-login-upgrade-prefix-invalid/u,
      "missing backup": /profile-login-upgrade-verified-authority-backup-required/u,
    };
    await assert.rejects(f.convert(), reasons[fault]);
    assert.deepEqual(snapshot(), before);
  });

it.each(["personal", "workspace", "witnessed workspace"] as const)("preserves marker 10 %s setup evidence across two cold refusals", async kind => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const { firstName, lastName, onboarding, ...base } = draft;
  const operation = kind === "personal" ? { ...base, firstName, lastName, onboarding, emailKey: "a".repeat(64),
    relay: { email: "fixture@example.invalid", salt: "b".repeat(32), passwordVerifier: "c".repeat(64) } }
    : { ...base, workspace: true, emailKey: null };
  const prior = { ...f.prior, operations: [] };
  const files = [path, f.witness, f.registry, f.marker, join(f.machine, "profile-pepper"), join(f.machine, "profile-verifiers.json")];
  write(path, operation);
  if (kind === "witnessed workspace") {
    write(f.witness, { ...prior, operations: [{ operationId: draft.operationId, digest: digest(operation) }] });
  } else {
    write(f.witness, prior);
    write(f.publication, { schemaVersion: 1, kind: "profile", installationId: f.current.installationId,
      prior, document: f.document, operation: { kind: "write", operation } });
    files.push(f.publication);
  }
  const before = files.map(file => readFileSync(file));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.start(), kind === "personal" ? /profile-login-upgrade-personal-signup-pending/u : /profile-login-upgrade-publication-invalid/u);
    assert.deepEqual(files.map(file => readFileSync(file)), before);
    assert.deepEqual(readdirSync(directory), [name]);
    assert.equal(existsSync(f.publication), kind !== "witnessed workspace");
    assert.equal(existsSync(f.intent), false);
    assert.equal(existsSync(join(f.machine, "authority-seal-key")), false);
  }
});

it.each(["initial", "touch", "changed", "version-2"] as const)("checks marker 5 signup evidence at the %s boundary", async boundary => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const { credentials, onboarding, ...fields } = draft;
  assert.ok(onboarding);
  const attempt = { attemptId: randomUUID(), generation: 1, method: "touch", expiresAt: draft.createdAt, state: "complete",
    ceremony: { credentialId: "fixture", requestId: "fixture", mechanism: "native-platform", softwareInterceptionDisabled: true } };
  const operation = boundary === "version-2" ? { ...draft, emailKey: "a".repeat(64) } : {
    ...fields, schemaVersion: 1, emailKey: "a".repeat(64),
    credentialInitialization: { mode: "initial", keyId: credentials.keyId, phase: "admitted" },
    onboarding: { ...onboarding, duo: { state: "never-initialized", profileId: draft.profileId, revision: 0 },
      attempts: boundary === "initial" ? [] : [attempt] },
  };
  const document = { ...f.document, schemaVersion: 3 };
  write(path, operation);
  write(f.marker, { schemaVersion: 5 });
  write(f.registry, document);
  write(f.witness, { ...f.prior, schemaVersion: 4, digest: digest(document), erasures: [], duo: [], completedRestores: [],
    operations: [{ operationId: name.slice(0, -5), digest: digest(operation) }] });
  const observed = boundary === "changed" ? { ...operation, commandId: randomUUID() } : operation;
  if (boundary === "changed") write(path, observed);
  rmSync(join(f.machine, "browser-roots.json"));
  rmSync(join(f.machine, "credential-operations"), { recursive: true, force: true });
  mkdirSync(join(f.machine, "duo-credentials"), { recursive: true, mode: 0o700 });
  const files = [path, f.witness, f.registry, f.marker, join(f.machine, "profile-pepper"), join(f.machine, "profile-verifiers.json")];
  const before = files.map(file => readFileSync(file));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.start(true), boundary === "changed" ? /profile-control-upgrade-prior-mismatch/u : /profile-control-upgrade-operation-pending/u);
    assert.deepEqual(files.map(file => readFileSync(file)), before);
    assert.equal(existsSync(f.intent), false);
  }
  assert.deepEqual(read(path), observed);
  assert.deepEqual(read(f.marker), { schemaVersion: 5 });
});

it("settles a captured marker 10 draft abort without creating a personal workspace", async () => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const operation = { ...draft, emailKey: "a".repeat(64), onboarding: { accountId: randomUUID(), generation: 1, attempts: [], abort: { operationId: randomUUID(), generation: 2 } } };
  const prior = { ...f.prior, operations: [{ operationId: draft.operationId, digest: digest(operation) }] };
  rmSync(join(dirname(f.machine), "profiles", draft.profileId), { recursive: true, force: true });
  write(path, operation);
  write(f.witness, prior);
  write(f.publication, { schemaVersion: 1, kind: "draft-abort", installationId: f.current.installationId, prior,
    capture: { operation, membership: [], databases: [] } });
  await f.start();
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(f.publication), false);
  assert.deepEqual(read(f.registry), f.current);
  const once = [f.registry, f.witness, f.marker].map(file => readFileSync(file));
  await f.start();
  assert.deepEqual([f.registry, f.witness, f.marker].map(file => readFileSync(file)), once);
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(f.publication), false);
});

async function erasedAbortPublication() {
  const f = await createBoundProfileFixture({ pending: "onboarding" });
  onTestFinished(() => f.close());
  const root = f.machine.stateRoot, machine = join(root, "machine"), directory = join(machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  assert.ok(draft.onboarding);
  const abort = SignUpOperationSchema.parse({ ...draft, onboarding: { ...draft.onboarding, generation: draft.onboarding.generation + 1,
    abort: { operationId: randomUUID(), generation: draft.credentials.generation + 1 } } });
  f.machine.machine.publishProfileOperation(abort);
  eraseCanonicalDraftCredentials(f.machine, f.admission, abort);
  const head = join(machine, "credential-keys", draft.profileId + ".json"), bytes = readFileSync(head);
  assert.equal(CanonicalCredentialHeadSchema.parse(read(head)).state, "erased");
  await f.closeController();
  const paths = stoppedLoginStore(root, f.workspace), operation = { ...abort, emailKey: "a".repeat(64) };
  write(path, operation);
  const prior = { ...read(paths.witness), operations: [{ operationId: draft.operationId, digest: digest({ ...draft, emailKey: operation.emailKey }) }] };
  write(paths.witness, prior);
  write(join(dirname(paths.witness), "profile-publication.json"), { schemaVersion: 1, kind: "profile", installationId: paths.current.installationId,
    prior, document: read(paths.registry), operation: { kind: "write", operation } });
  const census = vi.spyOn(processClosure, "proveProfileRootsUnused").mockImplementation(() => {});
  onTestFinished(() => census.mockRestore());
  const start = async (convert = false) => {
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    try {
      const admission = convert ? await RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, lifetime, { convertPredecessor: true })
        : RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.workspace, lifetime);
      admission.release();
    } finally { await lifetime.close(); }
  };
  assert.deepEqual(read(paths.marker), { schemaVersion: 10 });
  await assert.rejects(start(), /profile-login-upgrade-verified-authority-backup-required/u);
  assert.deepEqual(read(paths.marker), { schemaVersion: 10 });
  assert.deepEqual(readFileSync(head), bytes);
  assert.deepEqual(read(path), operation);
  assert.equal(existsSync(join(f.stateRoot, "backups", "authority")), false);
  return { ...paths, start, abort, head, bytes, operationPath: path, census, source: f.path, profileRoot: f.stateRoot,
    profiles: dirname(f.stateRoot), backups: join(f.stateRoot, "backups", "authority"), stage: join(dirname(paths.intent), ".login-removal.stage") };
}

async function stopAfterErasedAbortBackup(f: Awaited<ReturnType<typeof erasedAbortPublication>>) {
  const replace = privatePath.replacePrivateFile;
  const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, path) => {
    if (path === f.intent) throw new Error("synthetic erased abort backup stop");
    replace(source, path);
  });
  try { await assert.rejects(f.start(true), /synthetic erased abort backup stop/u); }
  finally { stop.mockRestore(); }
  assert.ok(existsSync(f.stage));
  assert.equal(existsSync(f.intent), false);
}

it.each(["uninterrupted", "backup staged", "seal moved"] as const)("preserves an erased credential head across marker 10 conversion and restart (%s)", async boundary => {
  const f = await erasedAbortPublication(), source = readFileSync(f.source);
  if (boundary === "backup staged") await stopAfterErasedAbortBackup(f);
  if (boundary === "seal moved") {
    const sync = privatePath.fsyncPath;
    const stop = vi.spyOn(privatePath, "fsyncPath").mockImplementation((path, mode) => {
      sync(path, mode);
      if (path === f.machine && !existsSync(join(f.machine, "profile-pepper"))) throw new Error("synthetic erased abort seal stop");
    });
    try { await assert.rejects(f.start(true), /synthetic erased abort seal stop/u); }
    finally { stop.mockRestore(); }
    assert.ok(existsSync(f.intent));
    assert.deepEqual(read(f.marker), { schemaVersion: 10 });
  }
  await f.start(true);
  assert.deepEqual(read(f.marker), { schemaVersion: 11 });
  assert.equal(existsSync(f.intent), false);
  assert.equal(existsSync(f.stage), false);
  assert.equal(readdirSync(f.backups).filter(name => name.endsWith(".manifest.json")).length, 1);
  for (const restart of [false, true]) {
    if (restart) await f.start();
    assert.deepEqual(readFileSync(f.head), f.bytes);
    assert.deepEqual(read(f.operationPath), f.abort);
    assert.deepEqual(readFileSync(f.source), source);
  }
});

it.each(["missing head", "wrong generation", "second profile", "process custody"] as const)("refuses erased abort backup with %s", async fault => {
  const f = await erasedAbortPublication();
  if (fault === "missing head") rmSync(f.head);
  if (fault === "wrong generation") write(f.head, { ...read(f.head), generation: f.abort.credentials.generation });
  if (fault === "second profile") mkdirSync(join(f.profiles, randomUUID()), { mode: 0o700 });
  if (fault === "process custody") f.census.mockImplementationOnce(() => { throw new Error("profile-process-closure-unproved"); });
  const reasons = { "missing head": /profile-draft-abort-head-changed/u, "wrong generation": /profile-draft-abort-head-changed/u, "second profile": /profile-login-upgrade-draft-membership-changed/u,
    "process custody": /profile-process-closure-unproved/u };
  const files = [f.operationPath, f.witness, f.registry, f.marker, f.source];
  const before = files.map(file => readFileSync(file));
  await assert.rejects(f.start(true), reasons[fault]);
  assert.deepEqual(files.map(file => readFileSync(file)), before);
  for (const path of [f.backups, f.stage, f.intent]) assert.equal(existsSync(path), false);
});

it.each(["head drift", "operation drift", "directory drift", "forged receipt", "changed manifest", "missing backup"] as const)(
  "refuses erased abort restart with %s", async fault => {
    const f = await erasedAbortPublication();
    await stopAfterErasedAbortBackup(f);
    const manifest = readdirSync(f.backups).find(name => name.endsWith(".manifest.json"));
    assert.ok(manifest);
    if (fault === "head drift") writeFileSync(f.head, Buffer.concat([f.bytes, Buffer.from("\n")]));
    if (fault === "operation drift") write(f.operationPath, { ...read(f.operationPath), commandId: randomUUID() });
    if (fault === "directory drift") {
      renameSync(join(f.profileRoot, "artifacts"), join(dirname(f.profiles), "displaced-artifacts"));
      mkdirSync(join(f.profileRoot, "artifacts"), { mode: 0o700 });
    }
    if (fault === "forged receipt") write(f.stage, { ...read(f.stage), mac: "0".repeat(64) });
    if (fault === "changed manifest") write(join(f.backups, manifest), { ...read(join(f.backups, manifest)), sha256: "0".repeat(64) });
    if (fault === "missing backup") rmSync(join(f.backups, manifest));
    const files = [f.stage, f.head, f.operationPath, f.witness, f.registry, f.marker, f.source];
    const before = files.map(file => readFileSync(file));
    const reasons = { "head drift": /profile-login-upgrade-verified-authority-backup-required/u, "operation drift": /profile-login-upgrade-backup-changed/u,
      "directory drift": /profile-login-upgrade-verified-authority-backup-required/u, "forged receipt": /profile-login-upgrade-backup-changed/u,
      "changed manifest": /profile-login-upgrade-verified-authority-backup-required/u, "missing backup": /profile-login-upgrade-verified-authority-backup-required/u };
    await assert.rejects(f.start(true), reasons[fault]);
    assert.deepEqual(files.map(file => readFileSync(file)), before);
    assert.equal(existsSync(f.intent), false);
  });

it.each(["unknown", "conflict", "wrong-operation"] as const)("retains marker 10 publication evidence on %s refusal", async fault => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const operation = { ...draft, emailKey: "a".repeat(64) };
  write(path, operation);
  const prior = { ...f.prior, operations: [{ operationId: draft.operationId, digest: digest(operation) }] };
  write(f.witness, prior);
  const intent = { kind: fault === "unknown" ? "unknown" : "profile", schemaVersion: 1, installationId: f.current.installationId,
    document: f.document, prior, operation: { kind: "delete", operationId: draft.operationId } };
  write(f.publication, intent);
  if (fault === "conflict") write(join(dirname(f.witness), "account-deletion.json"), {});
  const reason = { unknown: /profile-login-upgrade-publication-invalid/u, conflict: /profile-login-upgrade-conflicting-journals/u,
    "wrong-operation": /profile-operation-publication-uncertain/u };
  await assert.rejects(f.start(), reason[fault]);
  assert.deepEqual(read(f.publication), intent);
  assert.deepEqual(read(path), operation);
  assert.deepEqual(read(f.witness), prior);
  assert.equal(existsSync(f.intent), false);
});

it.each(["onboarding-finish", "incomplete-profile-draft"] as const)("holds marker 10 %s when personal registration proof is required", async kind => {
  const f = await cold(true), directory = join(f.machine, "operations");
  const [name] = readdirSync(directory);
  assert.ok(name);
  const path = join(directory, name), draft = SignUpOperationSchema.parse(read(path));
  const operation = { ...draft, emailKey: "a".repeat(64) };
  const prior = { ...f.prior, operations: [{ operationId: draft.operationId, digest: digest(operation) }] };
  const head = { device: 1, inode: 1, digest: "b".repeat(64) };
  const credentials = { head, files: ["protected", "duo", "chatgpt"].map(kind => ({ kind, ...head })) };
  const verifiers = read(join(f.machine, "profile-verifiers.json"));
  const intent = { kind, schemaVersion: 1, installationId: f.current.installationId, prior, priorDocument: f.document, document: f.document,
    priorVerifiers: verifiers, verifiers, ...(kind === "onboarding-finish" ? { operation, credentials, pepper: head, databases: [] }
      : { capture: { operation, credentials, membership: [], databases: [] } }) };
  write(path, operation);
  write(f.witness, prior);
  write(f.publication, intent);
  await assert.rejects(f.start(), kind === "onboarding-finish" ? /profile-login-upgrade-registration-proof-required/u
    : /profile-login-upgrade-incomplete-personal-draft/u);
  assert.deepEqual(read(f.publication), intent);
  assert.deepEqual(read(path), operation);
  assert.deepEqual(read(f.registry), f.document);
  assert.deepEqual(read(f.witness), prior);
  assert.equal(existsSync(f.intent), false);
});

it.each(["intact", "truncated", "changed-source", "conflicting-intent", "foreign"] as const)(
  "checks the unpublished login backup on cold restart with %s evidence", async fault => {
    const f = await cold(), replace = privatePath.replacePrivateFile;
    const stage = join(dirname(f.intent), ".login-removal.stage");
    const verifier = join(f.machine, "profile-verifiers.json");
    const stop = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((source, path) => {
      if (path === f.intent) throw new Error("synthetic backup stop");
      replace(source, path);
    });
    try {
      await assert.rejects(f.convert(), /synthetic backup stop/u);
    } finally {
      stop.mockRestore();
    }
    assert.ok(existsSync(stage));
    assert.equal(existsSync(f.intent), false);
    const bytes = readFileSync(stage);
    assert.deepEqual(read(f.marker), { schemaVersion: 10 });
    assert.deepEqual(read(f.registry), f.document);
    assert.deepEqual(read(f.witness), f.prior);
    if (fault === "intact") {
      const unrelated = join(dirname(stage), ".unrelated.tmp");
      writeFileSync(unrelated, "unrelated", { mode: 0o600 });
      await f.convert(true);
      const once = readFileSync(f.witness);
      await f.start(true);
      assert.deepEqual(readFileSync(f.witness), once);
      assert.deepEqual(read(f.registry), f.current);
      assert.deepEqual(read(f.marker), { schemaVersion: 11 });
      assert.equal(readFileSync(unrelated, "utf8"), "unrelated");
      for (const path of [stage, f.intent, verifier]) assert.equal(existsSync(path), false);
      return;
    }
    if (fault === "truncated") writeFileSync(stage, bytes.subarray(0, bytes.length - 1));
    if (fault === "changed-source") writeFileSync(verifier, Buffer.concat([readFileSync(verifier), Buffer.from("\n")]));
    if (fault === "conflicting-intent") writeFileSync(f.intent, bytes, { mode: 0o600 });
    if (fault === "foreign") {
      const envelope = z.strictObject({ backup: z.record(z.string(), z.unknown()), mac: z.string().regex(/^[a-f0-9]{64}$/u) }).parse(read(stage));
      write(stage, { ...envelope, mac: envelope.mac === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64) });
    }
    const snapshot = () => [stage, verifier, f.marker, f.registry, f.witness, join(f.machine, "profile-pepper"), f.intent]
      .map(path => existsSync(path) ? readFileSync(path) : undefined);
    const before = snapshot();
    await assert.rejects(f.convert(), /profile-login-upgrade-(backup-changed|conflicting-journals)/u);
    await assert.rejects(f.convert(), /profile-login-upgrade-(backup-changed|conflicting-journals)/u);
    assert.deepEqual(snapshot(), before);
  });
