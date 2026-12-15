import { createHash, type Hash } from "node:crypto";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { createRestoreFenceIndex } from "./readonly-authority-snapshot.js";

type Section = Readonly<{ name: string; bytes: Buffer | undefined; through: Hash }>;
export type FenceDigest = Readonly<{ digest: string; sections: readonly Section[] }>;
type Index = Pick<ReturnType<typeof createRestoreFenceIndex>, "append" | "seal">;
type ReadTable = (index: Index) => void;

const byteLimit = 8 * 1024 * 1024;

function encodeTable(read: ReadTable, available: number) {
  const rows: string[] = [];
  const overflow = new RangeError("restore-fence-cache-capacity");
  let remaining = available;
  try {
    read({
      append(_index, _key, row) {
        remaining -= row.length * 2;
        if (remaining < 0) throw overflow;
        rows.push(row);
      },
      seal() {},
    });
  } catch (error) {
    if (error === overflow) return undefined;
    throw error;
  }
  const bytes = Buffer.from(JSON.stringify(rows.sort()));
  return bytes.length <= available ? bytes : undefined;
}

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

function hashLargeTable(hash: Hash, read: ReadTable) {
  const index = createRestoreFenceIndex();
  try {
    read(index);
    hashFenceRows(hash, index.orderedRows(0));
  } catch (error) {
    try { index.dispose(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "restore-fence-proof-capture-failed", { cause: cleanup }); }
    throw error;
  }
  index.dispose();
}

function hashTable(hash: Hash, read: ReadTable, stored: Buffer | undefined, available: number) {
  const bytes = stored && stored.length <= available ? stored : encodeTable(read, available);
  if (bytes) hash.update(bytes);
  else hashLargeTable(hash, read);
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
