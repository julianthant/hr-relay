import { constants, type DatabaseSync } from "node:sqlite";

const observing = new WeakSet<DatabaseSync>();

export function observeTables<T>(database: DatabaseSync, record: (table: string) => void, read: () => T): T {
  if (observing.has(database)) throw new Error("authority-observation-nested");
  const tables = new Set<string>();
  database.setAuthorizer((action, table) => {
    if (action === constants.SQLITE_READ && table !== null) tables.add(table);
    return constants.SQLITE_OK;
  });
  observing.add(database);
  try {
    return read();
  } finally {
    database.setAuthorizer(null);
    observing.delete(database);
    for (const table of tables) record(table);
  }
}
