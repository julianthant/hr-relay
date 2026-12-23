import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, it } from "vitest";
import { deriveBulkChildCommand } from "../../../../../src/rules/commands/command-groups.js";
import { BulkRunCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { accountingRecords } from "../../../../support/helpers/backend/authority-accounting-records.js";
import { openAuthorityHarness } from "../../../../support/helpers/phase1f-executor-harness.js";

const { BULK_COMMAND_ACCEPTANCE } = accountingRecords();
const REQUEST = BulkRunCommandRequestSchema.parse(BULK_COMMAND_ACCEPTANCE.request);
const CHILD = deriveBulkChildCommand(REQUEST, REQUEST.targets[0]);
const RESERVED = /command-group child identity requires its parent/u;
let fixture: Awaited<ReturnType<typeof openAuthorityHarness>>;

beforeEach(async () => { fixture = await openAuthorityHarness(); });
afterEach(async () => { await fixture.dispose(); });

it("refuses a reserved child id whose bulk parent was written after the reservations were read", () => {
  fixture.database.withAuthorityTransaction(({ commands }) => {
    commands.insert({ ...CHILD, commandId: randomUUID() });
    commands.acceptBulk(BULK_COMMAND_ACCEPTANCE);
    assert.throws(() => commands.insert(CHILD), RESERVED);
    assert.equal(commands.insert(CHILD, BULK_COMMAND_ACCEPTANCE.bulkCommandId).state, "inserted");
  });
});

it("frees a child id when the savepoint that wrote its bulk parent rolls back", () => {
  fixture.database.withAuthorityTransaction(({ commands }) => {
    assert.throws(() => fixture.database.withAuthorityTransaction(nested => {
      nested.commands.acceptBulk(BULK_COMMAND_ACCEPTANCE);
      assert.throws(() => nested.commands.assertIdentity(CHILD), RESERVED);
      throw new Error("undo-savepoint");
    }), /undo-savepoint/u);
    assert.equal(commands.insert(CHILD).state, "inserted");
  });
});

it("reads the reservations again after a rolled back and after a committed transaction", () => {
  const { database } = fixture;
  assert.throws(() => database.withAuthorityTransaction(({ commands }) => {
    commands.acceptBulk(BULK_COMMAND_ACCEPTANCE);
    assert.throws(() => commands.assertIdentity(CHILD), RESERVED);
    throw new Error("undo-transaction");
  }), /undo-transaction/u);
  database.withAuthorityTransaction(({ commands }) => { commands.assertIdentity(CHILD); });
  database.withAuthorityTransaction(({ commands }) => { commands.acceptBulk(BULK_COMMAND_ACCEPTANCE); });
  database.withAuthorityTransaction(({ commands }) => {
    assert.throws(() => commands.insert(CHILD), RESERVED);
  });
});
