import { FencePaths, sha, type Node } from "./restore-fence-tree.js";
import type { readMetaRow } from "./authority-connection.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { outermostOperationProof } from "../configuration/credential-safe-file.js";
import { createRestoreFenceIndex } from "./readonly-authority-snapshot.js";
import { exclusiveSessionLeaseFromRow } from "./exclusive-session-leases.js";
import {
  captureRestoreWriteFenceProof, evidenceTable, pages, protectsHistory, quoteColumn, Tables, type FenceSource, type FenceTable,
} from "./restore-write-fences.js";

type FenceWriter = FenceSource & Pick<Parameters<typeof readMetaRow>[0], "exec" | "function">;
type Key = string | number;
type Row = Readonly<Record<string, unknown>>;
type Table = Readonly<{ name: FenceTable; key: string }>;
type Tree = Readonly<{ paths: FencePaths | undefined; spilled: boolean; root: Node | undefined; digest: string; tables: readonly Table[] }>;
const cacheBytes = 8 * 1024 * 1024;
const bytesPerLeafAndBranch = 1024;
const leafLimit = cacheBytes / bytesPerLeafAndBranch;
const writerLeafLimit = leafLimit / 4;
const keyBudget = cacheBytes / 8;
const memory = new FencePaths();
const rowKey = z.union([z.string(), z.number().int()]);
const primary = z.tuple([z.strictObject({ name: z.string() })]);
const empty = sha("restore-fences:v2:empty");

function rowLeaf(name: FenceTable, path: string, row: Row | undefined): Node | undefined {
  const lease = name === "exclusive_session_leases";
  if (!row || (lease && exclusiveSessionLeaseFromRow(row).releasedAt !== null)) return undefined;
  const digest = sha("row:" + path + canonicalJsonStringify(row));
  return { prefix: path, digest, leaves: 1, protected: lease || protectsHistory(name, row) };
}

function tree(tables: readonly Table[], root: Node | undefined, paths?: FencePaths): Tree {
  const names = tables.filter(table => table.name !== "exclusive_session_leases").map(table => table.name);
  const digest = root?.protected ? sha("restore-fences:v2:" + JSON.stringify(names) + root.digest) : empty;
  const spilled = !paths && (root?.leaves ?? 0) > leafLimit;
  return { paths, tables, root: spilled ? undefined : root, digest, spilled };
}

type Index = ReturnType<typeof createRestoreFenceIndex>;

function spill(index: Index, node: Node) {
  if (node.children) {
    for (const child of node.children) spill(index, child);
  } else index.append(0, Number(node.protected), node.prefix + node.digest);
}

function orderedRoot(index: Index) {
  index.seal();
  let root: Node | undefined;
  for (const { key, canonical } of index.orderedRows(0)) {
    const prefix = canonical.slice(0, 64);
    const leaf = { prefix, digest: canonical.slice(64), protected: key === 1, leaves: 1 };
    root = memory.replace(root, prefix, leaf, true);
  }
  return root;
}

function update(root: Node | undefined, path: string, leaf: Node | undefined, paths?: FencePaths) {
  const next = (paths ?? memory).replace(root, path, leaf);
  return paths && next?.children && next.leaves > writerLeafLimit ? paths.promote(next) : next;
}

type FenceBuild = { paths: FencePaths | undefined; root?: Node | undefined; index?: Index };

function appendLeaf(build: FenceBuild, leaf: Node | undefined) {
  if (!leaf) return;
  if (build.index) return spill(build.index, leaf);
  build.root = update(build.root, leaf.prefix, leaf, build.paths);
  if (!build.paths && build.root && build.root.leaves > leafLimit) {
    build.index = createRestoreFenceIndex();
    spill(build.index, build.root);
    build.root = undefined;
  }
}

export function readFenceTree(source: FenceSource, paths?: FencePaths): Tree {
  const evidence = evidenceTable(sql => source.prepare(sql).iterate());
  const names = Tables.map((name): FenceTable => name === "run_evidence" ? evidence : name);
  if (source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='exclusive_session_leases'").get()) {
    names.push("exclusive_session_leases");
  }
  const column = source.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0");
  const tables = names.map(name => ({ name, key: primary.parse(column.all(name))[0].name }));
  const build: FenceBuild = { paths };
  let result: Tree;
  try {
    for (const { name, key } of tables) {
      for (const row of pages(source, `SELECT * FROM ${name}`, key)) {
        const path = sha(JSON.stringify([name, rowKey.parse(row[key])]));
        appendLeaf(build, rowLeaf(name, path, row));
      }
    }
    result = tree(tables, build.index ? orderedRoot(build.index) : build.root, paths);
  } catch (error) {
    try { build.index?.dispose(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "restore-fence-digest-failed", { cause: cleanup }); }
    throw error;
  }
  build.index?.dispose();
  return result;
}

export function witnessDigest(database: FenceSource, version: 1 | 2) {
  if (version === 2) return readFenceTree(database).digest;
  using proof = captureRestoreWriteFenceProof(read => read(database));
  return proof.digest;
}

type Changes = Map<Table, Set<Key>>;
type Capture = { schema: number; temp: number; changes: Changes; remaining: number; release: () => void };
const captures = new WeakMap<FenceWriter, Capture>();
const cookie = (db: FenceWriter, schema: "main" | "temp") =>
  z.number().int().parse(db.prepare(`PRAGMA ${schema}.schema_version`).get()?.schema_version);

function install(db: FenceWriter, tables: readonly Table[]): Capture {
  captures.delete(db);
  const changes: Changes = new Map();
  db.function("relay_fence_key", (index, value) => {
    const table = tables[z.number().int().parse(index)];
    if (!table) throw new Error("restore-fence-table-invalid");
    const key = rowKey.parse(value);
    if (capture.remaining < 0) return null;
    const keys = changes.get(table) ?? new Set<Key>();
    if (!keys.has(key)) capture.remaining -= 128 + (typeof key === "string" ? key.length * 2 : 8);
    if (capture.remaining < 0) {
      changes.clear();
      return null;
    }
    keys.add(key);
    changes.set(table, keys);
    return null;
  });
  for (const [index, { name, key }] of tables.entries()) {
    const column = quoteColumn(key);
    for (const action of ["INSERT", "DELETE", "UPDATE"]) {
      const trigger = `relay_fence_${name}_${action}`;
      const before = action === "INSERT" ? "" : `SELECT relay_fence_key(${index},OLD.${column});`;
      const after = action === "DELETE" ? "" : `SELECT relay_fence_key(${index},NEW.${column});`;
      db.exec(`DROP TRIGGER IF EXISTS temp.${trigger}`);
      db.exec(`CREATE TEMP TRIGGER ${trigger} AFTER ${action} ON main.${name} BEGIN ${before} ${after} END`);
    }
  }
  const capture = {
    changes, remaining: -1, schema: cookie(db, "main"), temp: cookie(db, "temp"),
    release: () => {
      changes.clear();
      capture.remaining = -1;
    },
  };
  captures.set(db, capture);
  return capture;
}

function advance(source: FenceSource, prior: Tree, changes: Changes) {
  let root = prior.root;
  for (const [{ name, key }, keys] of changes) {
    const column = quoteColumn(key);
    const lookup = source.prepare(`SELECT * FROM ${name} WHERE ${column}=?`);
    for (const value of keys) {
      const path = sha(JSON.stringify([name, value]));
      root = update(root, path, rowLeaf(name, path, lookup.get(value)), prior.paths);
      if (!prior.paths && root && root.leaves > leafLimit) return readFenceTree(source);
    }
  }
  return tree(prior.tables, root, prior.paths);
}

export function releaseFenceRows(db: FenceWriter) {
  const capture = captures.get(db);
  if (capture) {
    capture.release();
    unregister(capture.release);
  }
  discardPending(db);
}

export function trackFenceRows(db: FenceWriter, prior: Tree) {
  const cached = captures.get(db);
  if (db.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers !== 1) db.exec("PRAGMA recursive_triggers=ON");
  const capture = cached && cached.schema === cookie(db, "main") && cached.temp === cookie(db, "temp")
    ? cached : install(db, prior.tables);
  capture.changes.clear();
  capture.remaining = prior.paths ? keyBudget : prior.spilled ? -1 : cacheBytes - (prior.root?.leaves ?? 0) * bytesPerLeafAndBranch;
  const proof = outermostOperationProof();
  if (proof && !proof.release.includes(capture.release)) proof.release.push(capture.release);
  return (source: FenceSource = db, gap = false) => {
    try {
      if (gap || capture.remaining < 0 || capture.schema !== cookie(db, "main") || capture.temp !== cookie(db, "temp")
        || db.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers !== 1) {
        capture.release();
        prior.paths?.dispose();
        return readFenceTree(source, prior.paths);
      }
      return advance(source, prior, capture.changes);
    } finally { capture.release(); }
  };
}

type Committed = Readonly<{ publication: string; high: number; dataVersion: number; schema: number; tree: Tree }>;
const committed = new WeakMap<FenceWriter, Committed>();

type Pending = { paths: FencePaths; release: () => void };
const pending = new WeakMap<FenceWriter, Pending>();

function unregister(release: () => void) {
  const proof = outermostOperationProof();
  if (!proof) return;
  const index = proof.release.indexOf(release);
  if (index >= 0) proof.release.splice(index, 1);
}

function stage(db: FenceWriter, paths: FencePaths) {
  const owner = { paths, release: () => { if (pending.get(db) === owner) discardPending(db); } };
  pending.set(db, owner);
  outermostOperationProof()?.release.push(owner.release);
  return owner;
}

function discardPending(db: FenceWriter) {
  const owner = pending.get(db);
  if (!owner) return;
  pending.delete(db);
  unregister(owner.release);
  if (committed.get(db)?.tree.paths !== owner.paths) owner.paths.dispose();
}

export function closeFenceWriter(db: FenceWriter) {
  releaseFenceRows(db);
  const cache = committed.get(db);
  committed.delete(db);
  cache?.tree.paths?.dispose();
}

export function prepareFenceCommit(db: FenceWriter, cursor: number, dataVersion: number) {
  discardPending(db);
  const schema = cookie(db, "main"), cache = committed.get(db);
  const reusable = cache && cache.high === cursor && cache.dataVersion === dataVersion && cache.schema === schema;
  if (!reusable) closeFenceWriter(db);
  const paths = reusable ? cache.tree.paths : new FencePaths();
  if (!paths) throw new Error("restore-fence-paths-missing");
  const owner = stage(db, paths);
  const before = reusable ? cache.tree : readFenceTree(db, paths);
  const finish = trackFenceRows(db, before);
  let finished = false;
  return {
    publication: reusable ? cache.publication : undefined,
    digest: before.digest,
    finish(high: number | undefined) {
      if (finished || pending.get(db) !== owner) throw new Error("restore-fence-custody-lost");
      finished = true;
      committed.delete(db);
      const next = finish(db, high === undefined);
      return {
        digest: next.digest,
        settled(publication: string) {
          if (pending.get(db) !== owner) throw new Error("restore-fence-custody-lost");
          if (high === undefined) return discardPending(db);
          pending.delete(db);
          unregister(owner.release);
          committed.set(db, { publication, high, dataVersion, schema, tree: next });
        },
      };
    },
  };
}
