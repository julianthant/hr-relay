import { createHash, type Hash } from "node:crypto";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { createRestoreFenceIndex } from "./readonly-authority-snapshot.js";

type Section = Readonly<{ name: string; bytes: Buffer | undefined; through: Hash }>;
export type FenceDigest = Readonly<{ digest: string; sections: readonly Section[] }>;
type FenceIndex = ReturnType<typeof createRestoreFenceIndex>;
type Index = Pick<FenceIndex, "append" | "seal">;
type ReadTable = (index: Index) => void;

const byteLimit = 8 * 1024 * 1024;

export function hashFenceRows(hash: Hash, rows: Iterable<{ canonical: string }>) {
  hash.update("[");
  let first = true;
  for (const row of rows) {
    if (!first) hash.update(",");
    first = false;
    hash.update(JSON.stringify(row.canonical));
  }
  hash.update("]");
}

function hashReadRows(hash: Hash, read: ReadTable, available: number) {
  const rows: { key: string | number; canonical: string }[] = [];
  const spill: { index: FenceIndex | undefined } = { index: undefined };
  let remaining = available;
  let bytes: Buffer | undefined;
  try {
    read({
      append(_table, key, canonical) {
        remaining -= canonical.length * 2;
        if (remaining < 0 && spill.index === undefined) {
          spill.index = createRestoreFenceIndex();
          for (const row of rows.splice(0)) spill.index.append(0, row.key, row.canonical);
        }
        if (spill.index) spill.index.append(0, key, canonical);
        else rows.push({ key, canonical });
      },
      seal() { spill.index?.seal(); },
    });
    if (spill.index) hashFenceRows(hash, spill.index.orderedRows(0));
    else {
      bytes = Buffer.from(JSON.stringify(rows.map(row => row.canonical).sort()));
      hash.update(bytes);
    }
  } catch (error) {
    try { spill.index?.dispose(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "restore-fence-proof-capture-failed", { cause: cleanup }); }
    throw error;
  }
  spill.index?.dispose();
  return bytes && bytes.length <= available ? bytes : undefined;
}

function hashTable(hash: Hash, read: ReadTable, stored: Buffer | undefined, available: number) {
  const reusable = stored && stored.length <= available ? stored : undefined;
  if (reusable) hash.update(reusable);
  const bytes = reusable ?? hashReadRows(hash, read, available);
  hash.update("}");
  return bytes;
}

export function digestSections<Table extends string>(
  summary: { tables: readonly Table[]; unresolved: readonly string[] },
  changed: ReadonlySet<string>,
  prior: FenceDigest | undefined,
  read: (name: Table, index: Index) => void,
): FenceDigest {
  const sections: Section[] = [];
  let remaining = byteLimit;
  let prefix = true;
  let hash = createHash("sha256").update('{"tables":[');
  for (const [index, name] of summary.tables.entries()) {
    const cached = prior?.sections[index];
    const reuse = cached !== undefined && cached.name === name && !changed.has(name);
    prefix = prefix && reuse;
    if (prefix && cached) {
      hash = cached.through.copy();
      sections.push(cached);
      remaining -= cached.bytes?.length ?? 0;
      continue;
    }
    hash.update(index ? "," : "").update(`{"name":${JSON.stringify(name)},"rows":`);
    const bytes = hashTable(hash, target => read(name, target), reuse ? cached.bytes : undefined, remaining);
    remaining -= bytes?.length ?? 0;
    sections.push({ name, bytes, through: hash.copy() });
  }
  const digest = hash.update(`],"unresolved":${canonicalJsonStringify(summary.unresolved)}}`).digest("hex");
  return { sections, digest };
}
