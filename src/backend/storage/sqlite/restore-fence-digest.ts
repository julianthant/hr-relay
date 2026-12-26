import { hash } from "node:crypto";
import type { readMetaRow } from "./authority-connection.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { exclusiveSessionLeaseFromRow } from "./exclusive-session-leases.js";
import {
  captureRestoreWriteFenceProof, evidenceTable, pages, protectsHistory, quoteColumn, Tables, type FenceSource, type FenceTable,
} from "./restore-write-fences.js";

type FenceWriter = FenceSource & Pick<Parameters<typeof readMetaRow>[0], "exec" | "function">;
type Key = string | number;
type Row = Readonly<Record<string, unknown>>;
type Node = Readonly<{ prefix: string; digest: string; protected: boolean; children?: readonly Node[] }>;
type Table = Readonly<{ name: FenceTable; key: string }>;
type Tree = Readonly<{ root: Node | undefined; digest: string; tables: readonly Table[] }>;
const rowKey = z.union([z.string(), z.number().int()]);
const primary = z.tuple([z.strictObject({ name: z.string() })]);
const sha = (input: string) => hash("sha256", input);
const empty = sha("restore-fences:v2:empty");

function branch(prefix: string, children: Node[]): Node | undefined {
  if (children.length < 2) return children[0];
  children.sort((a, b) => a.prefix < b.prefix ? -1 : 1);
  const digest = sha("branch:" + children.map(child => child.digest).join(""));
  return { prefix, children, digest, protected: children.some(child => child.protected) };
}

function replace(root: Node | undefined, path: string, leaf: Node | undefined): Node | undefined {
  if (!root || root.prefix === path) return leaf;
  if (!path.startsWith(root.prefix)) {
    if (!leaf) return root;
    let split = 0;
    while (root.prefix[split] === path[split]) split++;
    return branch(path.slice(0, split), [root, leaf]);
  }
  if (!root.children) throw new Error("restore-fence-tree-invalid");
  const depth = root.prefix.length;
  const child = root.children.find(item => item.prefix[depth] === path[depth]);
  const updated = replace(child, path, leaf);
  const children = root.children.filter(item => item !== child);
  if (updated) children.push(updated);
  return branch(root.prefix, children);
}

function applyRow(root: Node | undefined, name: FenceTable, key: Key, row: Row | undefined) {
  const path = sha(JSON.stringify([name, key]));
  const lease = name === "exclusive_session_leases";
  if (!row || (lease && exclusiveSessionLeaseFromRow(row).releasedAt !== null)) return replace(root, path, undefined);
  const digest = sha("row:" + path + canonicalJsonStringify(row));
  return replace(root, path, { prefix: path, digest, protected: lease || protectsHistory(name, row) });
}

function tree(tables: readonly Table[], root: Node | undefined): Tree {
  const names = tables.filter(table => table.name !== "exclusive_session_leases").map(table => table.name);
  const digest = root?.protected ? sha("restore-fences:v2:" + JSON.stringify(names) + root.digest) : empty;
  return { tables, root, digest };
}

export function readFenceTree(source: FenceSource): Tree {
  const evidence = evidenceTable(sql => source.prepare(sql).iterate());
  const names = Tables.map((name): FenceTable => name === "run_evidence" ? evidence : name);
  if (source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='exclusive_session_leases'").get()) {
    names.push("exclusive_session_leases");
  }
  const column = source.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0");
  const tables = names.map(name => ({ name, key: primary.parse(column.all(name))[0].name }));
  let root: Node | undefined;
  for (const { name, key } of tables) {
    for (const row of pages(source, `SELECT * FROM ${name}`, key)) {
      root = applyRow(root, name, rowKey.parse(row[key]), row);
    }
  }
  return tree(tables, root);
}

export function witnessDigest(database: FenceSource, version: 1 | 2) {
  if (version === 2) return readFenceTree(database).digest;
  using proof = captureRestoreWriteFenceProof(read => read(database));
  return proof.digest;
}

type Changes = Map<Table, Set<Key>>;
type Capture = { schema: number; temp: number; changes: Changes };
const captures = new WeakMap<FenceWriter, Capture>();
const cookie = (db: FenceWriter, schema: "main" | "temp") =>
  z.number().int().parse(db.prepare(`PRAGMA ${schema}.schema_version`).get()?.schema_version);

function install(db: FenceWriter, tables: readonly Table[]): Capture {
  captures.delete(db);
  const changes: Changes = new Map();
  db.function("relay_fence_key", (index, value) => {
    const table = tables[z.number().int().parse(index)];
    if (!table) throw new Error("restore-fence-table-invalid");
    const keys = changes.get(table) ?? new Set<Key>();
    keys.add(rowKey.parse(value));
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
  const capture = { changes, schema: cookie(db, "main"), temp: cookie(db, "temp") };
  captures.set(db, capture);
  return capture;
}

function advance(source: FenceSource, prior: Tree, changes: Changes) {
  let root = prior.root;
  for (const [{ name, key }, keys] of changes) {
    const column = quoteColumn(key);
    const lookup = source.prepare(`SELECT * FROM ${name} WHERE ${column}=?`);
    for (const value of keys) root = applyRow(root, name, value, lookup.get(value));
  }
  return tree(prior.tables, root);
}

export function trackFenceRows(db: FenceWriter, prior: Tree) {
  const cached = captures.get(db);
  if (db.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers !== 1) db.exec("PRAGMA recursive_triggers=ON");
  const capture = cached && cached.schema === cookie(db, "main") && cached.temp === cookie(db, "temp")
    ? cached : install(db, prior.tables);
  capture.changes.clear();
  return (source: FenceSource = db) => {
    if (capture.schema !== cookie(db, "main") || capture.temp !== cookie(db, "temp")
      || db.prepare("PRAGMA recursive_triggers").get()?.recursive_triggers !== 1) return readFenceTree(source);
    return advance(source, prior, capture.changes);
  };
}

type Committed = Readonly<{ publication: string; high: number; dataVersion: number; schema: number; tree: Tree }>;
const committed = new WeakMap<FenceWriter, Committed>();

export function prepareFenceCommit(db: FenceWriter, cursor: number, dataVersion: number) {
  const schema = cookie(db, "main"), cache = committed.get(db);
  const reusable = cache && cache.high === cursor && cache.dataVersion === dataVersion && cache.schema === schema;
  const before = reusable ? cache.tree : readFenceTree(db);
  const finish = trackFenceRows(db, before);
  return {
    publication: reusable ? cache.publication : undefined,
    digest: before.digest,
    finish(high: number | undefined) {
      const next = high === undefined ? readFenceTree(db) : finish();
      return {
        digest: next.digest,
        settled(publication: string) {
          if (high === undefined) committed.delete(db);
          else committed.set(db, { publication, high, dataVersion, schema, tree: next });
        },
      };
    },
  };
}
