import { constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { noSymlinkAncestry, readPrivateFile, statDirectory } from "../configuration/credential-safe-file.js";
import { fsyncPath, privatePathRejects } from "../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { backupLogNames, loadCustodyNative } from "../windows-backup-handles.js";

const entry = z.strictObject({
  kind: z.enum(["logs.tmp", "sqlite.tmp", "manifest.json.tmp", ...backupLogNames]),
  id: z.string().regex(/^\d+\/\d+$/u),
  note: z.string().regex(/^\d+\/\d+$/u),
});
type Kind = z.infer<typeof entry>["kind"];
const reported = z.strictObject({ reported: z.literal(true), note: entry.shape.note });
const noteName = /^\.authority-([a-f0-9-]{36})\.attempt$/u;
const changed = () => new Error("windows-backup-stage-changed");

export function backupIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (privatePathRejects(path, stat, stat.isDirectory() ? "directory-0700" : "file-0600")) throw changed();
  return [stat.dev, stat.ino].join("/");
}

function write(path: string, flags: "wx" | "a", contents: (id: string) => string) {
  const descriptor = openSync(path, flags === "wx" ? flags : constants.O_WRONLY | constants.O_APPEND, 0o600);
  let failure: { error: unknown } | undefined;
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    if (privatePathRejects(path, stat, "file-0600")) throw changed();
    const id = [stat.dev, stat.ino].join("/");
    writeFileSync(descriptor, contents(id));
    fsyncSync(descriptor);
    return id;
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try { closeSync(descriptor); }
    catch (error) { throw retainAuthoritySourceClosure(failure ? [failure.error, error] : [error], { descriptor: { descriptor } }); }
  }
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
  let warned = false;
  for (const line of new TextDecoder("utf8", { fatal: true }).decode(file.bytes).trimEnd().split("\n")) {
    const row = z.union([entry, reported]).parse(JSON.parse(line));
    if (row.note !== note || warned) throw changed();
    if ("reported" in row) {
      warned = true;
      continue;
    }
    if (ids.has(row.kind)) throw changed();
    ids.set(row.kind, row.id);
  }
  if (!ids.has("logs.tmp")) throw changed();
  return { note, ids, warned };
}

function recover(directory: string, token: string, held: () => void, { note, ids }: ReturnType<typeof readAttempt>) {
  const prefix = join(directory, ".authority-" + token);
  const path = prefix + ".attempt";
  const root = prefix + ".logs.tmp";
  const native = loadCustodyNative();
  const remove = (file: string, kind: Kind) => {
    if (!lstatSync(file, { throwIfNoEntry: false })) return;
    held();
    const expected = ids.get(kind);
    if (!expected || backupIdentity(file) !== expected) throw changed();
    native.removeBackup(file, expected, kind === "logs.tmp");
  };
  if (lstatSync(root, { throwIfNoEntry: false })) {
    if (backupIdentity(root) !== ids.get("logs.tmp")) throw changed();
    for (const name of readdirSync(root)) {
      const kind = backupLogNames.find(file => file === name);
      if (!kind) throw changed();
      remove(join(root, name), kind);
    }
    remove(root, "logs.tmp");
  }
  remove(prefix + ".manifest.json.tmp", "manifest.json.tmp");
  remove(prefix + ".sqlite.tmp", "sqlite.tmp");
  for (const stem of unpublished(directory, token)) {
    for (const name of backupLogNames) remove(stem + "." + name, name);
    remove(stem, "sqlite.tmp");
  }
  held();
  native.removeBackup(path, note);
  fsyncPath(directory);
}

function unpublished(directory: string, token: string) {
  const names = new Set(readdirSync(directory));
  const stems = new Set<string>();
  for (const name of names) {
    const log = backupLogNames.find(file => name.endsWith("." + file));
    const stem = log ? name.slice(0, -log.length - 1) : name;
    if (!/^authority-g\d+-\d{17}-/u.test(stem) || !stem.endsWith("-" + token + ".shutdown.sqlite")) continue;
    if (!names.has(stem + ".manifest.json") && !names.has(stem + ".manifest.json.retiring")) stems.add(join(directory, stem));
  }
  return stems;
}

function warnOnce(path: string, attempt: ReturnType<typeof readAttempt>, error: unknown) {
  if (hasUnprovedSourceClosure(error)) throw error;
  if (!(error instanceof Error) || error.message !== "windows-backup-stage-changed") return true;
  if (attempt.warned) return false;
  write(path, "a", current => {
    if (current !== attempt.note) throw changed();
    return JSON.stringify({ reported: true, note: current }) + "\n";
  });
  return true;
}

export function recoverWindowsAttempts(directory: string, held: () => void) {
  if (!noSymlinkAncestry(directory, new Map())) return 0;
  statDirectory(directory, "authority backup", 0o700);
  let count = 0;
  const noted = new Set<string>();
  let failure: { error: unknown } | undefined;
  for (const name of readdirSync(directory)) {
    const token = noteName.exec(name)?.[1];
    if (!token) continue;
    held();
    const path = join(directory, name);
    const attempt = readAttempt(path);
    noted.add(token);
    try {
      recover(directory, z.uuidv4().parse(token), held, attempt);
      count++;
    } catch (error) {
      if (warnOnce(path, attempt, error)) failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  for (const name of readdirSync(directory)) {
    const token = /^\.authority-([a-f0-9-]{36})\..*\.tmp/u.exec(name)?.[1];
    if (token && !noted.has(token)) throw changed();
  }
  return count;
}
