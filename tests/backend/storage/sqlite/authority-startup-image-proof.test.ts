import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { observeStartupImageDigest, startupImageDigest } from "../../../../src/backend/storage/sqlite/authority-startup-image-proof.js";

it("gives the same image digest from the blocking and the thread-pool hash", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE rows(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO rows VALUES (1, 'one'), (2, 'two')");
    const blocking = startupImageDigest(database);
    expect(blocking.state).toBe("observed");
    expect(await observeStartupImageDigest(database)).toEqual(blocking);
  } finally { database.close(); }
});

it("reports an unavailable digest from both hashes when the image cannot be serialized", async () => {
  const database = new DatabaseSync(":memory:");
  database.close();
  expect(startupImageDigest(database)).toEqual({ state: "unavailable" });
  expect(await observeStartupImageDigest(database)).toEqual({ state: "unavailable" });
});
