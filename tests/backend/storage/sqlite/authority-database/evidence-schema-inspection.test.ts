import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { evidencePlanInputs } from "../../../../../src/backend/storage/sqlite/authority-database/evidence-schema-inspection.js";

const PLAN_TABLES = ["runs", "write_intents", "run_results", "gate_results", "run_delegations", "run_checkpoints", "database_upgrades"];
const opened: DatabaseSync[] = [];
afterEach(() => { for (const database of opened.splice(0)) database.close(); });

function planImage(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  opened.push(database);
  for (const table of [...PLAN_TABLES, "settings"]) database.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY, body TEXT)`);
  database.exec("PRAGMA user_version=7; INSERT INTO runs VALUES ('run-1','{}'); INSERT INTO settings VALUES ('theme','dark')");
  return database;
}

it("keeps the evidence-plan inputs when only tables outside the plan change", () => {
  const database = planImage(), before = evidencePlanInputs(database);
  database.exec("UPDATE settings SET body='light'; INSERT INTO settings VALUES ('zoom','2')");
  expect(evidencePlanInputs(database)).toBe(before);
});

it.each(PLAN_TABLES.map(table => [table]))("changes the evidence-plan inputs when a %s row is added", table => {
  const database = planImage(), before = evidencePlanInputs(database);
  database.exec(`INSERT INTO ${table} VALUES ('added','{}')`);
  expect(evidencePlanInputs(database)).not.toBe(before);
});

it.each([
  ["an edited run", "UPDATE runs SET body='{\"state\":\"terminal\"}'"],
  ["a removed run", "DELETE FROM runs"],
  ["a new schema version", "PRAGMA user_version=8"],
])("changes the evidence-plan inputs after %s", (_change, sql) => {
  const database = planImage(), before = evidencePlanInputs(database);
  database.exec(sql);
  expect(evidencePlanInputs(database)).not.toBe(before);
});
