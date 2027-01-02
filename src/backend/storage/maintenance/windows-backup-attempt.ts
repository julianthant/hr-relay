import { constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { noSymlinkAncestry, readPrivateFile, statDirectory } from "../configuration/credential-safe-file.js";
import { fsyncPath, privatePathRejects, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { assertWindowsBackupSelfContained, parseCurrentBackupManifest, backupManifestToken } from "../sqlite/backup-manifests.js";
import { publishWindowsPrivateFile } from "../windows-private-path.js";
import { backupLogNames, loadCustodyNative } from "../windows-backup-handles.js";

const entry = z.strictObject({
  kind: z.enum(["logs.tmp", "sqlite.tmp", "manifest.json.tmp", ...backupLogNames]),
  id: z.string().regex(/^\d+\/\d+$/u),
  note: z.string().regex(/^\d+\/\d+$/u),
});
type Kind = z.infer<typeof entry>["kind"];
const attemptName = /^\.authority-([a-f0-9-]{36})\.(?:attempt|.*\.tmp.*)$/u;
const publishedMember = /^(authority-g\d+-\d{17}-([a-f0-9-]{36})(?:\.shutdown)?\.sqlite)(?:\.(timeline\.db|dashboard\.db))?$/u;
const changed = () => new Error("windows-backup-stage-changed");

function backupEntry(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n)) throw changed();
  if (privatePathRejects(path, stat, stat.isDirectory() ? "directory-0700" : "file-0600")) throw changed();
  return { id: [stat.dev, stat.ino].join("/"), directory: stat.isDirectory() };
}

export function backupIdentity(path: string) {
  return backupEntry(path).id;
}

function write(path: string, flags: "wx" | "a", contents: (id: string) => string) {
  const descriptor = openSync(path, flags === "wx" ? flags : constants.O_WRONLY | constants.O_APPEND, 0o600);
  let id: string | undefined;
  let failure: { error: unknown } | undefined;
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (privatePathRejects(path, stat, "file-0600")) throw changed();
    id = [stat.dev, stat.ino].join("/");
    writeFileSync(descriptor, contents(id));
    fsyncSync(descriptor);
  } catch (error) { failure = { error }; }
  try { closeSync(descriptor); }
  catch (error) { throw retainAuthoritySourceClosure(failure ? [failure.error, error] : [error], { descriptor: { descriptor } }); }
  if (failure) throw failure.error;
  if (!id) throw changed();
  return id;
}

export function windowsAttempt(root: string, owned: Map<string, string>) {
  const note = root.slice(0, -".logs.tmp".length) + ".attempt";
  let expected: string | undefined;
  const record = (kind: Kind, path: string, id: string) => {
    owned.set(path, id);
    expected = write(note, expected ? "a" : "wx", current => {
      if (expected && expected !== current) throw changed();
      return JSON.stringify({ kind, id, note: current }) + "\n";
    });
  };
  record("logs.tmp", root, backupIdentity(root));
  return {
    create(path: string, kind: Kind, text = "") {
      record(kind, path, write(path, "wx", () => text));
    },
    finish() {
      if (!expected) throw changed();
      loadCustodyNative().removeBackup(note, expected);
      fsyncPath(dirname(note));
    },
  };
}

function readAttempt(path: string) {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 4096 });
  if (!file) throw changed();
  const note = [file.identity.device, file.identity.inode].join("/");
  const ids = new Map<Kind, string>();
  for (const line of new TextDecoder("utf8", { fatal: true }).decode(file.bytes).trimEnd().split("\n")) {
    const row = entry.parse(JSON.parse(line));
    if (row.note !== note || ids.has(row.kind)) throw changed();
    ids.set(row.kind, row.id);
  }
  if (!ids.has("logs.tmp")) throw changed();
  return { note, ids };
}

function readPublication(path: string, expected: string, token: string) {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 64_000 });
  if (!file || [file.identity.device, file.identity.inode].join("/") !== expected) throw changed();
  const manifest = parseCurrentBackupManifest(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
  const member = publishedMember.exec(manifest.backupFileName);
  if (!member || member[1] !== manifest.backupFileName || member[2] !== token || !manifest.logFiles) throw changed();
  return join(dirname(path), manifest.backupFileName);
}

function setAsideManifest(prefix: string, ids: Map<Kind, string>, outside: boolean) {
  const directory = dirname(prefix);
  const token = basename(prefix).slice(".authority-".length);
  const matches = readdirSync(directory).filter(name => backupManifestToken(name) === token);
  const stage = prefix + ".manifest.json.tmp";
  const expected = ids.get("manifest.json.tmp");
  if (matches.length === 0 && !outside && !expected) return;
  if (!expected || matches.length > 1) throw changed();
  const final = matches.length === 1 ? join(directory, matches[0]) : undefined;
  const state = readPublication(final ?? stage, expected, token);
  if (final) {
    if (final !== state + ".manifest.json") throw changed();
    publishWindowsPrivateFile(final, stage);
    fsyncPath(directory);
  }
  if (backupIdentity(stage) !== expected) throw changed();
  return { stage, state };
}

function* backupEntries(folder: string): Generator<{ path: string; id: string; directory: boolean }> {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    const current = backupEntry(path);
    yield { path, ...current };
    if (current.directory) yield* backupEntries(path);
  }
}

function assertNoDisplacedEntries(prefix: string, ids: Map<Kind, string>, manifest: ReturnType<typeof setAsideManifest>) {
  const recorded = new Set(ids.values());
  const required = new Map<string, Kind>();
  if (manifest) {
    required.set(manifest.stage, "manifest.json.tmp");
    required.set(manifest.state, "sqlite.tmp");
    for (const log of backupLogNames) required.set(manifest.state + "." + log, log);
  }
  for (const { path, id, directory } of backupEntries(dirname(prefix))) {
    const kind = required.get(path);
    if (!kind && !recorded.has(id)) continue;
    if (!kind || directory || id !== ids.get(kind)) throw changed();
    if (kind !== "manifest.json.tmp") assertWindowsBackupSelfContained(path);
    required.delete(path);
  }
  if (required.size) throw changed();
}

export function linkedAttempt(directory: string, path: string) {
  const parent = dirname(path);
  if (parent === directory) return attemptName.test(basename(path));
  return dirname(parent) === directory && attemptName.test(basename(parent)) && parent.endsWith(".logs.tmp");
}

function recover(prefix: string, held: () => boolean, outside: boolean, checkFolder: (folder: string) => void) {
  const path = prefix + ".attempt";
  const { note, ids } = readAttempt(path);
  const root = prefix + ".logs.tmp";
  const native = loadCustodyNative();
  if (lstatSync(root, { throwIfNoEntry: false })) {
    checkFolder(root);
    const folder = ids.get("logs.tmp");
    if (!folder || backupIdentity(root) !== folder) throw changed();
    for (const name of readdirSync(root)) {
      const kind = name === "state.sqlite.tmp" ? "sqlite.tmp" : backupLogNames.find(file => file === name);
      const expected = kind && ids.get(kind);
      const file = join(root, name);
      held();
      if (!expected || backupIdentity(root) !== folder || backupIdentity(file) !== expected) throw changed();
      native.removeBackup(file, expected);
    }
    held();
    native.removeBackup(root, folder, true);
  }
  if (!held()) return false;
  const manifest = setAsideManifest(prefix, ids, outside);
  if (!held()) return false;
  assertNoDisplacedEntries(prefix, ids, manifest);
  native.removeBackup(path, note);
  fsyncPath(dirname(path));
  return true;
}

function interrupted(names: string[]) {
  const attempts = new Map<string, boolean>();
  const present = new Set(names);
  for (const name of names) {
    const stage = attemptName.exec(name)?.[1];
    if (stage) {
      const outside = !name.endsWith(".attempt") && !name.endsWith(".logs.tmp");
      attempts.set(stage, outside || attempts.get(stage) === true);
    }
    const member = publishedMember.exec(name);
    if (member && !present.has(member[1] + ".manifest.json") && !present.has(member[1] + ".manifest.json.retiring")) attempts.set(member[2], true);
  }
  return attempts;
}

const isolatedWarnings = new Set<string>();

function reportAttempt(prefix: string, failures: unknown[], fullCustody: boolean) {
  if (fullCustody) {
    try { writePrivateStage(prefix + ".reported", Buffer.alloc(0)); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) throw error;
      failures.push(error);
    }
    if (isolatedWarnings.delete(prefix)) return;
  } else {
    if (isolatedWarnings.has(prefix)) return;
    isolatedWarnings.add(prefix);
  }
  process.stderr.write("[dashboard] An unfinished backup file could not be identified. Relay left it in place.\n");
}

export function recoverWindowsAttempts(directory: string, held: () => boolean, checkFolder: (folder: string) => void) {
  if (!noSymlinkAncestry(directory, new Map())) return 0;
  statDirectory(directory, "authority backup", 0o700);
  let count = 0;
  const names = readdirSync(directory);
  const failures: unknown[] = [];
  for (const [token, outside] of interrupted(names)) {
    held();
    const prefix = join(directory, ".authority-" + token);
    try {
      z.uuidv4().parse(token);
      if (recover(prefix, held, outside, checkFolder)) count++;
    } catch (error) {
      if (hasUnprovedSourceClosure(error)) throw error;
      const fullCustody = held();
      if (names.includes(".authority-" + token + ".reported")) continue;
      reportAttempt(prefix, failures, fullCustody);
    }
  }
  if (failures.length) throw new AggregateError(failures, "windows-backup-warning-failed");
  return count;
}
