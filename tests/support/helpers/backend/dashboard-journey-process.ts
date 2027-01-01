import assert from "node:assert/strict";
import { copyFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GateResultRecordSchema } from "../../../../src/models/workflow/gates.js";
import { testProcessImport } from "../../compiled-process.js";
import { scaledMs } from "../../time-scale.js";
import { createBoundProfileFixture } from "../admission-fixture.js";
import { credentialKeychainTestEnvironment } from "../credential-keychain-fake.js";
import { startOwnedChild } from "../owned-child.js";
import { journeyUcpathControls } from "../separations-journey-ucpath.js";
import { contactControls, journeyWorkerControls } from "./journey-worker-controls.js";
import { editStoredProof } from "./stored-proof-edit.js";

const DASHBOARD_CHILD = join(process.cwd(), "tests", "support", "processes", "dashboard-signal-child.ts");
const LISTENING = /dashboard BFF listening on (127\.0\.0\.1:\d+)/u;
const SQLITE_BUSY = 5;
const RETRY_MS = 250;

type OwnedChild = Awaited<ReturnType<typeof startOwnedChild>>["child"];

function listeningOrigin(child: OwnedChild, output: string[]): Promise<string> {
  const listening = Promise.withResolvers<string>();
  const collect = (chunk: Buffer) => {
    output.push(chunk.toString("utf8"));
    const address = LISTENING.exec(output.join(""))?.[1];
    if (address !== undefined) listening.resolve(`http://${address}`);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return listening.promise;
}

function journeyReader(path: string) {
  return (sql: string, ...values: string[]) => {
    using database = new DatabaseSync(path, { readOnly: true });
    return database.prepare(sql).all(...values);
  };
}

function storedWrites(read: ReturnType<typeof journeyReader>) {
  return {
    contacts: () => read(`SELECT i.id, i.run_id, i.status, count(a.id) AS attempts FROM write_intents i
      LEFT JOIN write_attempts a ON a.intent_id=i.id WHERE json_extract(i.payload_json,'$.taskId')='ucpath/save-emergency-contact'
      GROUP BY i.id ORDER BY i.rowid`).map(row => ({ id: String(row.id), runId: String(row.run_id), status: String(row.status), attempts: Number(row.attempts) })),
    contactRefusals: () => read(`SELECT run_id, json_extract(payload_json,'$.earlierWriteIntentId') AS earlier FROM run_failures
      WHERE code='EARLIER_SAVE_UNRESOLVED'`).map(row => ({ runId: String(row.run_id), earlier: String(row.earlier) })),
    parkedWrites: () => read(`SELECT id, json_extract(payload_json, '$.taskId') AS task, json_extract(payload_json, '$.message') AS message,
      json_extract(payload_json, '$.authorityReason') AS reason FROM write_intents WHERE status = 'parked' ORDER BY rowid`)
      .map(row => ({ writeIntentId: String(row.id), task: String(row.task), message: String(row.message), reason: String(row.reason) })),
    writeAttempts: () => read("SELECT id, payload_json FROM write_attempts ORDER BY rowid"),
    writeIntents: () => read("SELECT id FROM write_intents").length,
    writes: () => read("SELECT json_extract(payload_json, '$.taskId') AS task, status, generation FROM write_intents ORDER BY rowid")
      .map(row => ({ task: String(row.task), status: String(row.status), tries: Number(row.generation) })),
  };
}

function storedRows(path: string) {
  const read = journeyReader(path);
  return {
    ocrFor: (parent: string, digest: string) => read(`SELECT id FROM runs WHERE parent_id=? AND workflow='ocr'
      AND json_extract(lifecycle_json,'$.input.parsed.value.document.sha256')=?`, parent, digest).map(row => String(row.id))[0],
    signer: (parent: string) => read("SELECT id FROM runs WHERE parent_id=? AND workflow='i9-lookup' AND outcome='failed'", parent).map(row => String(row.id))[0],
    i9People: (parent: string) => read("SELECT id, outcome FROM runs WHERE parent_id=? AND workflow='i9-check' ORDER BY rowid", parent)
      .map(row => ({ id: String(row.id), outcome: row.outcome })),
    result: (id: string): unknown => {
      const [row] = read("SELECT payload_json FROM run_results WHERE run_id=?", id);
      return row === undefined ? undefined : JSON.parse(String(row.payload_json));
    },
    decision: (id: string): unknown => {
      const [row] = read(`SELECT json_extract(payload_json,'$.request') AS request FROM command_audits
        WHERE json_extract(payload_json,'$.request.target.runId')=? AND json_extract(payload_json,'$.request.type') IN ('retry','cancel')`, id);
      return row === undefined ? undefined : JSON.parse(String(row.request));
    },
    publications: (id: string) => ({
      workbooks: read("SELECT id FROM workbook_library WHERE id LIKE 'workflow:%'").map(row => String(row.id)),
      saves: read("SELECT id FROM run_checkpoints WHERE run_id=? AND node_id='save-workbook'", id).length,
      updates: read(`SELECT f.id FROM artifacts f, json_each(f.payload_json,'$.updates') u
        WHERE f.kind='generated' AND json_extract(u.value,'$.record.sourceRunId')=?`, id).length,
    }),
    reviews: () => read("SELECT DISTINCT run_id FROM ocr_review_revisions").map(row => String(row.run_id)),
    parkedReview: (parent: string) => read(`SELECT r.id FROM runs r WHERE r.parent_id = ? AND r.state = 'parked-gate'
      AND EXISTS (SELECT 1 FROM ocr_review_revisions v WHERE v.run_id = r.id)`, parent).map(row => String(row.id))[0],
    runCommands: (runId: string, type: string) => read(`SELECT command_id, json_extract(payload_json,'$.result.state') AS state
      FROM command_audits WHERE json_extract(payload_json,'$.request.target.runId')=? AND json_extract(payload_json,'$.request.type')=?
      AND json_extract(payload_json,'$.request.family')='run'`, runId, type).map(row => ({ commandId: String(row.command_id), state: row.state })),
    startOutcomes: () => read(`SELECT json_extract(payload_json,'$.request.target.workflowId') AS workflow,
      json_extract(payload_json,'$.result.state') AS state, json_extract(payload_json,'$.result.code') AS code
      FROM command_audits WHERE json_extract(payload_json,'$.request.family')='start'`)
      .map(({ workflow, state, code }) => ({ workflow, state, code })),
    runs: () => read("SELECT id, state, outcome FROM runs ORDER BY rowid")
      .map(row => ({ runId: String(row.id), state: String(row.state), outcome: row.outcome === null ? null : String(row.outcome) })),
    failures: () => read("SELECT run_id, code, json_extract(payload_json, '$.nodeId') AS node, json_extract(payload_json, '$.summary') AS summary FROM run_failures ORDER BY rowid")
      .map(row => ({ runId: String(row.run_id), code: String(row.code), nodeId: String(row.node), summary: String(row.summary) })),
    gateAnswers: (runId: string) => read("SELECT gate_id, payload_json FROM gate_results WHERE run_id = ? ORDER BY rowid", runId)
      .map(row => ({ gateId: String(row.gate_id), answer: GateResultRecordSchema.parse(JSON.parse(String(row.payload_json))).result.value })),
    batch(runId: string) {
      const [batch] = read("SELECT b.id, b.version FROM run_batches b JOIN runs r ON r.batch_id = b.id WHERE r.id = ?", runId);
      assert.ok(batch);
      return { batchId: String(batch.id), expectedVersion: Number(batch.version) };
    },
    ...storedWrites(read),
  };
}

export async function startDashboardJourneyProcess(cleanups: (() => Promise<void> | void)[], fault: "journey" | "fail-run-insert" | "refuse-retry" = "journey", capturedAt?: string) {
  const profile = await createBoundProfileFixture();
  cleanups.push(() => profile.close());
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(profile.workspace, name));
  await profile.closeController();
  const controls = mkdtempSync(join(tmpdir(), "relay-journey-"));
  cleanups.push(() => { rmSync(controls, { recursive: true, force: true }); });
  const worker = journeyWorkerControls(controls);
  worker.releaseSearch();
  const output: string[] = [];
  const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let origin = "";
  const { child, stop } = await startOwnedChild({
    command: process.execPath,
    args: ["--conditions=development", "--import", testProcessImport(), DASHBOARD_CHILD, profile.workspace, controls, fault, ...(capturedAt === undefined ? [] : [capturedAt])],
    env: credentialKeychainTestEnvironment(process.env), readyMs: scaledMs(60_000), stopMs: 5_000, skipTerm: true, expectedExit: 0,
    async ready(started) {
      started.once("close", (code, signal) => { exited.resolve({ code, signal }); });
      origin = await listeningOrigin(started, output);
    },
  }).catch((cause: unknown) => { throw new Error(`the dashboard did not start\n${output.join("")}`, { cause }); });
  cleanups.push(stop, async () => {
    child.kill("SIGINT");
    assert.deepEqual(await exited.promise, { code: 0, signal: null }, output.join(""));
  });
  const failure = join(controls, "fail-ucpath");
  return { origin, contact: contactControls(controls), output: () => output.join(""), stored: storedRows(profile.path), worker, ucpath: journeyUcpathControls(controls),
    async damageQueuedEnding(writeIntentId: string, markFailed: () => Promise<void>) {
      const damage = join(controls, "damage-ending");
      writeFileSync(damage, writeIntentId);
      try {
        await markFailed();
      } finally {
        rmSync(damage);
      }
      cleanups.push(() => {
        using store = new DatabaseSync(profile.path, { timeout: 5000 });
        editStoredProof(store, undefined, `UPDATE write_intents SET payload_json=(SELECT json_extract(payload_json,'$.writeResolution')
          FROM command_audits WHERE json_extract(payload_json,'$.request.type')='fail-read-back'
          AND json_extract(payload_json,'$.writeResolution.writeIntentId')=?) WHERE id=? AND status='parked'`, [writeIntentId, writeIntentId]);
      });
    },
    conflictWithFailedSigners() { writeFileSync(join(controls, "i9-conflict"), ""); },
    i9Searches: () => readFileSync(join(controls, "i9-searches"), "utf8").trim().split("\n"),
    breakUcpath(earlierWriteIntentId = "") { writeFileSync(failure, earlierWriteIntentId); },
    repairUcpath() { rmSync(failure); } };
}

function claimed(turn: DatabaseSync): boolean {
  try {
    turn.exec("BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    if (error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY) return false;
    throw error;
  }
}

export async function takeJourneyTurn(): Promise<() => void> {
  const turn = new DatabaseSync(join(tmpdir(), "journey-turn.db"), { timeout: 0 });
  while (!claimed(turn)) await new Promise(resolve => setTimeout(resolve, RETRY_MS));
  return () => { turn.close(); };
}
