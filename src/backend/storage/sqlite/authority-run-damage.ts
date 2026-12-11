import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { isSqliteDamage, RunUnreadableError } from "./authority-errors.js";

const CheckpointOwnerSchema = z.strictObject({ rowid: z.number().int(), run_id: RunIdSchema, workflow: z.string(), item_id: z.string() });
type CheckpointOwner = z.infer<typeof CheckpointOwnerSchema>;
type NativeRow = Record<string, SQLOutputValue>;
type LocalizedDamage = Readonly<{ rows: ReadonlySet<number>; items: ReadonlySet<string> }>;

const inspecting = new WeakMap<DatabaseSync, LocalizedDamage>();
const admitted = new WeakMap<DatabaseSync, LocalizedDamage>();
function itemKey(workflow: string, item: string): string {
  return JSON.stringify([workflow, item]);
}

function independentTerminalRun(database: DatabaseSync, checkpoint: CheckpointOwner): boolean {
  return database.prepare(`SELECT 1 FROM runs WHERE id=? AND workflow=? AND item_id=? AND state='terminal'
    AND parent_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM runs AS peer WHERE peer.id<>runs.id
      AND ((peer.workflow=runs.workflow AND peer.item_id=runs.item_id) OR peer.parent_id=runs.id))
    AND NOT EXISTS (SELECT 1 FROM write_intents WHERE run_id=runs.id)
    AND NOT EXISTS (SELECT 1 FROM write_attempts WHERE run_id=runs.id)`)
    .get(checkpoint.run_id, checkpoint.workflow, checkpoint.item_id) !== undefined;
}

function identifyDamage(database: DatabaseSync): LocalizedDamage {
  const read = database.prepare("SELECT payload_json FROM run_checkpoints WHERE rowid=?");
  const rows = new Set<number>(), items = new Set<string>();
  for (const raw of database.prepare("SELECT rowid,run_id,workflow,item_id FROM run_checkpoints").iterate()) {
    const checkpoint = CheckpointOwnerSchema.parse(raw);
    try { read.get(checkpoint.rowid); }
    catch (error) {
      if (!isSqliteDamage(error) || !independentTerminalRun(database, checkpoint)) throw error;
      rows.add(checkpoint.rowid);
      items.add(itemKey(checkpoint.workflow, checkpoint.item_id));
    }
  }
  return { rows, items };
}

export class LocalizedRunDamageUnprovedError extends Error {
  constructor(cause: unknown) {
    super("localized-run-damage-unproved", { cause });
    this.name = "LocalizedRunDamageUnprovedError";
  }
}

export function proveLocalizedRunDamage(database: DatabaseSync, cause: unknown, verify: () => void): void {
  const damage = identifyDamage(database);
  if (damage.rows.size === 0) throw cause;
  inspecting.set(database, damage);
  try { verify(); }
  catch (error) { throw new LocalizedRunDamageUnprovedError(error); }
  finally { inspecting.delete(database); }
  admitted.set(database, damage);
}

export function isDamagedCheckpointItem(database: DatabaseSync, workflow: string, item: string): boolean {
  return (inspecting.get(database) ?? admitted.get(database))?.items.has(itemKey(workflow, item)) === true;
}

export function assertCheckpointItemReadable(database: DatabaseSync, workflow: string, item: string): void {
  if (admitted.get(database)?.items.has(itemKey(workflow, item)) === true) throw new RunUnreadableError();
}

export function localizedIntegrityCheck(database: DatabaseSync): boolean {
  if (!inspecting.has(database)) return false;
  const tables = database.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name<>'run_checkpoints'").all();
  for (const raw of tables) {
    const table = z.object({ name: z.string() }).parse(raw).name.replaceAll("'", "''");
    const rows = database.prepare(`PRAGMA main.integrity_check('${table}')`).all();
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") throw new Error("localized-run-damage-shared-integrity-unproved");
  }
  return true;
}

function* undamagedCheckpointRows(database: DatabaseSync, damage: LocalizedDamage, order: "id" | "run_id,node_id"): Iterable<NativeRow> {
  const read = database.prepare("SELECT * FROM run_checkpoints WHERE rowid=?");
  for (const { rowid } of database.prepare(`SELECT rowid FROM run_checkpoints ORDER BY ${order}`).iterate()) {
    if (typeof rowid !== "number") throw new Error("localized-run-damage-checkpoint-row-id-invalid");
    if (damage.rows.has(rowid)) continue;
    const row = read.get(rowid);
    if (row === undefined) throw new Error("localized-run-damage-checkpoint-row-missing");
    yield row;
  }
}

export function localizedCheckpointRows(database: DatabaseSync, order: "id" | "run_id,node_id"): Iterable<NativeRow> | undefined {
  const damage = inspecting.get(database) ?? admitted.get(database);
  return damage === undefined ? undefined : undamagedCheckpointRows(database, damage, order);
}
