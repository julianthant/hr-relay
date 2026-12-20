import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { inspectRunDamage } from "../../../../src/backend/storage/sqlite/authority-run-damage.js";
import { runLifecycleRequestFingerprint } from "../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { damageTerminalChainCheckpoint, seedFinishedRunTerminalChain, TERMINAL_CHAIN_NODE } from "../../../support/fixtures/integration/finished-run-terminal-chain.js";
import { EXIT_TERMINAL_AT } from "../../../support/fixtures/receipt-run-fixtures.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

type Chain = Readonly<{ runId: string; commandId: string; peerId: string; peerCommandId: string }>;
type Mutation = (database: DatabaseSync, chain: Chain) => void;
const clock = manualClock(new Date(EXIT_TERMINAL_AT));
const fixtures: Awaited<ReturnType<typeof createBoundProfileFixture>>[] = [];
const PayloadSchema = z.object({ payload_json: z.string() });

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

function write<Result>(path: string, work: (database: AuthorityDatabase) => Result) {
  const database = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "terminal-chain-fixture" }, { clock });
  try { return work(database); } finally { database.close(); }
}

function withoutTriggers(path: string, tables: readonly string[], work: (database: DatabaseSync) => void) {
  const database = new DatabaseSync(path);
  try {
    const triggers = z.array(z.object({ name: z.string(), sql: z.string() })).parse(database.prepare(
      `SELECT name, sql FROM sqlite_schema WHERE type='trigger' AND tbl_name IN (${tables.map(() => "?").join(",")})`).all(...tables));
    for (const { name } of triggers) database.exec(`DROP TRIGGER "${name}"`);
    work(database);
    for (const { sql } of triggers) database.exec(sql);
  } finally { database.close(); }
}

function dependency(database: DatabaseSync, runId: string) {
  const payload = PayloadSchema.parse(database.prepare("SELECT payload_json FROM run_results WHERE run_id=?").get(runId)).payload_json;
  const index = z.object({ dependencies: z.array(z.object({ nodeId: z.string() }).passthrough()) }).parse(JSON.parse(payload))
    .dependencies.findIndex(entry => entry.nodeId === TERMINAL_CHAIN_NODE);
  expect(index).toBeGreaterThanOrEqual(0);
  return `$.dependencies[${String(index)}]`;
}

function checkpointPayload(path: string, runId: string) {
  const reader = new DatabaseSync(path, { readOnly: true });
  try { return PayloadSchema.parse(reader.prepare("SELECT payload_json FROM run_checkpoints WHERE run_id=? AND node_id=?").get(runId, TERMINAL_CHAIN_NODE)).payload_json; }
  finally { reader.close(); }
}

async function seed(mutation?: Mutation) {
  const fixture = await createBoundProfileFixture();
  fixtures.push(fixture);
  const peer = runRecordOf({ seed: 961, enqueuedAt: EXIT_TERMINAL_AT });
  const peerCommandId = randomUUID();
  const seeded = write(fixture.path, database => {
    const finished = seedFinishedRunTerminalChain(database, fixture.path);
    database.authority.runs.enqueue(peer);
    requireLifecycleApplied(testRunService(database, clock).pause({ commandId: peerCommandId, runId: peer.envelope.runId, expectedVersion: peer.version }));
    return finished;
  });
  const chain = { runId: seeded.runId, commandId: seeded.commandId, peerId: peer.envelope.runId, peerCommandId };
  if (mutation !== undefined) withoutTriggers(fixture.path, ["commands", "command_audits", "run_results"], database => mutation(database, chain));
  damageTerminalChainCheckpoint(fixture.path, checkpointPayload(fixture.path, chain.runId));
  return { path: fixture.path, chain };
}

function prove(reader: DatabaseSync) {
  reader.exec("BEGIN");
  try { return inspectRunDamage(reader, () => inspectNativeAuthority(reader)); }
  catch (error) { return { kind: "held" as const, error }; }
  finally { reader.exec("ROLLBACK"); }
}

function copyCommand(database: DatabaseSync, chain: Chain, targetId: string) {
  database.prepare(`INSERT INTO commands SELECT ?, family, actor_id, NULL, ?, request_digest, request_json, state, outcome_json, created_at, updated_at
    FROM commands WHERE id=?`).run(randomUUID(), targetId, chain.commandId);
}

function setResult(database: DatabaseSync, chain: Chain, path: string, value: string) {
  database.prepare(`UPDATE run_results SET payload_json=json_set(payload_json, '${dependency(database, chain.runId)}${path}', json(?)) WHERE run_id=?`)
    .run(value, chain.runId);
}

function secondAudit(database: DatabaseSync, chain: Chain) {
  database.prepare("INSERT INTO command_audits SELECT ?, command_id, code, payload_json, created_at FROM command_audits WHERE command_id=?")
    .run(randomUUID(), chain.commandId);
}

it("confines a finished run whose result, terminal command and audit name the damaged checkpoint, before and after a peer commit", async () => {
  const { path, chain } = await seed();
  const reader = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: true });
  try {
    expect(prove(reader)).toMatchObject({ kind: "confined", runId: chain.runId });
    write(path, database => { database.authority.runs.enqueue(runRecordOf({ seed: 962, enqueuedAt: EXIT_TERMINAL_AT })); });
    expect(prove(reader)).toMatchObject({ kind: "confined", runId: chain.runId });
  } finally { reader.close(); }
});

it("holds a confined finished run when its terminal evidence changes between proofs", async () => {
  const { path, chain } = await seed();
  const reader = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: true });
  try {
    expect(prove(reader)).toMatchObject({ kind: "confined", runId: chain.runId });
    withoutTriggers(path, ["command_audits"], database => secondAudit(database, chain));
    expect(["held", "corrupt"]).toContain(prove(reader).kind);
  } finally { reader.close(); }
});

it("holds a finished run whose terminal audit is relinked to a peer's own lifecycle command", async () => {
  const { path, chain } = await seed();
  const control = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: true });
  try { expect(prove(control)).toMatchObject({ kind: "confined", runId: chain.runId }); }
  finally { control.close(); }
  withoutTriggers(path, ["command_audits"], database => {
    expect(database.prepare("SELECT family, target_id AS targetId FROM commands WHERE id=?").get(chain.peerCommandId))
      .toMatchObject({ family: "run-lifecycle", targetId: chain.peerId });
    const audits = (commandId: string) => z.object({ n: z.number() }).parse(database.prepare("SELECT count(*) AS n FROM command_audits WHERE command_id=?").get(commandId)).n;
    const peerAudits = audits(chain.peerCommandId);
    expect(audits(chain.commandId)).toBe(1);
    expect(database.prepare("UPDATE command_audits SET command_id=? WHERE command_id=?").run(chain.peerCommandId, chain.commandId).changes).toBe(1);
    expect([audits(chain.commandId), audits(chain.peerCommandId)]).toEqual([0, peerAudits + 1]);
  });
  const reader = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: true });
  try { expect(["held", "corrupt"]).toContain(prove(reader).kind); }
  finally { reader.close(); }
});

function causes(error: unknown): string[] {
  return error instanceof Error ? [error.message, ...causes(error.cause)] : [];
}

function rebindWorker(database: DatabaseSync, chain: Chain, workerId: string) {
  const ClaimSchema = z.object({ workerId: z.string() }).passthrough();
  const CommandSchema = z.object({
    operation: z.string(),
    requestFingerprint: z.string(),
    fence: z.object({ workerId: z.string() }).passthrough(),
    request: z.object({ terminal: z.object({ authorization: z.object({ claim: ClaimSchema }).passthrough() }).passthrough() }).passthrough(),
  }).passthrough();
  const row = z.object({ request_json: z.string(), outcome_json: z.string() })
    .parse(database.prepare("SELECT request_json, outcome_json FROM commands WHERE id=?").get(chain.commandId));
  const command = CommandSchema.parse(JSON.parse(row.request_json));
  expect(command.fence.workerId).toBe(command.request.terminal.authorization.claim.workerId);
  expect(command.fence.workerId).not.toBe(workerId);
  expect(command.requestFingerprint).toBe(runLifecycleRequestFingerprint(command.operation, command.request));
  const request = { ...command.request, terminal: { ...command.request.terminal, authorization: { ...command.request.terminal.authorization,
    claim: { ...command.request.terminal.authorization.claim, workerId } } } };
  const rebound = { ...command, fence: { ...command.fence, workerId }, request,
    requestFingerprint: runLifecycleRequestFingerprint(command.operation, request) };
  const json = canonicalJsonStringify(rebound);
  const outcome = canonicalJsonStringify({ ...z.object({}).passthrough().parse(JSON.parse(row.outcome_json)), request: rebound });
  expect(database.prepare("UPDATE commands SET request_json=?, request_digest=?, outcome_json=? WHERE id=?")
    .run(json, sha256Hex(json), outcome, chain.commandId).changes).toBe(1);
  expect(database.prepare("UPDATE command_audits SET payload_json=? WHERE command_id=?").run(outcome, chain.commandId).changes).toBe(1);
}

it("holds a finished run whose consistent terminal chain names another worker than the stored completion", async () => {
  const { path, chain } = await seed((database, seeded) => rebindWorker(database, seeded, "foreign-worker"));
  const reader = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: true });
  try {
    const command = z.object({ request_json: z.string(), outcome_json: z.string() })
      .parse(reader.prepare("SELECT request_json, outcome_json FROM commands WHERE id=?").get(chain.commandId));
    const audit = PayloadSchema.parse(reader.prepare("SELECT payload_json FROM command_audits WHERE command_id=?").get(chain.commandId));
    expect(command.request_json).toContain('"workerId":"foreign-worker"');
    expect(audit.payload_json).toBe(command.outcome_json);
    const proof = prove(reader);
    expect(["held", "corrupt"]).toContain(proof.kind);
    const chainOfCauses = causes("error" in proof ? proof.error : undefined);
    expect(chainOfCauses, JSON.stringify(chainOfCauses)).toContain("checkpoint-damage-terminal-command");
  } finally { reader.close(); }
});

it.each<[string, Mutation]>([
  ["an unrelated run's command naming the checkpoint", (database, chain) => copyCommand(database, chain, chain.peerId)],
  ["a second terminal command", (database, chain) => copyCommand(database, chain, chain.runId)],
  ["a second audit for the terminal command", secondAudit],
  ["a malformed audit", (database, chain) => database.prepare("UPDATE command_audits SET payload_json=json_remove(payload_json, '$.completedAt') WHERE command_id=?")
    .run(chain.commandId)],
  ["a mismatched terminal claim generation", (database, chain) => database.prepare("UPDATE commands SET request_json=json_set(request_json, '$.fence.claimGeneration', 99) WHERE id=?")
    .run(chain.commandId)],
  ["a mismatched embedded checkpoint field", (database, chain) => setResult(database, chain, ".implFingerprint", JSON.stringify("0".repeat(64)))],
  ["a write-linked result dependency", (database, chain) => setResult(database, chain, ".operationSources",
    JSON.stringify([{ path: "status", identity: { writeIntentId: randomUUID() } }]))],
  ["a delegation result naming the checkpoint", (database, chain) => setResult(database, chain, ".state", JSON.stringify("child-resolved"))],
  ["a mixed reference inside the result", (database, chain) => {
    const tuple = database.prepare(`SELECT run_id AS runId, workflow AS workflowId, item_id AS itemId, node_id AS nodeId, attempt, claim_generation AS claimGeneration
      FROM run_checkpoints WHERE run_id=? AND node_id=?`).get(chain.runId, TERMINAL_CHAIN_NODE);
    database.prepare("UPDATE run_results SET payload_json=json_set(payload_json, '$.result.value.fixtureReference', json(?)) WHERE run_id=?")
      .run(JSON.stringify(tuple), chain.runId);
  }],
])("holds a finished run with %s", async (_name, mutation) => {
  const { path } = await seed(mutation);
  const reader = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: true });
  try { expect(["held", "corrupt"]).toContain(prove(reader).kind); }
  finally { reader.close(); }
});
