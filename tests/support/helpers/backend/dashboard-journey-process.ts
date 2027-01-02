import assert from "node:assert/strict";
import { copyFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { GateResultRecordSchema } from "../../../../src/models/workflow/gates.js";
import { CHANGE_LOG_TABLE } from "../../../../src/models/config/authority.js";
import { ProfileDatabaseBindingSchema } from "../../../../src/models/profiles/profile.js";
import { authoritySourceDatabaseIdentity } from "../../../../src/backend/storage/sqlite/database-identity.js";
import { ASSISTANT_JOURNEY_IMPORT } from "../../fixtures/backend/assistant-journey.js";
import { testProcessImport } from "../../compiled-process.js";
import { scaledMs } from "../../time-scale.js";
import { createBoundProfileFixture } from "../admission-fixture.js";
import { credentialKeychainTestEnvironment } from "../credential-keychain-fake.js";
import { startOwnedChild } from "../owned-child.js";
import { beforeDeadline } from "../owned-child-deadline.js";
import { journeyUcpathControls } from "../separations-journey-ucpath.js";
import { onboardingControls } from "../onboarding-journey-sessions.js";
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

type StoredRead = (sql: string, ...values: (string | number)[]) => Record<string, SQLOutputValue>[];

function authorityObservation(read: StoredRead) {
  return {
    authorityPosition() {
      const [row] = read(`SELECT authority_generation AS generation, installation_id AS installationId, profile_id AS profileId,
        coalesce((SELECT seq FROM sqlite_sequence WHERE name = ?), 0) AS cursor FROM database_states WHERE id = 1`, CHANGE_LOG_TABLE);
      assert.ok(typeof row?.generation === "number" && typeof row.cursor === "number");
      const binding = ProfileDatabaseBindingSchema.parse({ installationId: row.installationId, profileId: row.profileId });
      return { generation: row.generation, cursor: row.cursor, source: authoritySourceDatabaseIdentity({ kind: "profile", binding }) };
    },
    authorityTables: (after: number, through: number) => read(`SELECT table_name AS name, count(*) AS entries FROM ${CHANGE_LOG_TABLE}
      WHERE seq > ? AND seq <= ? GROUP BY table_name ORDER BY table_name`, after, through)
      .map(row => ({ name: String(row.name), entries: Number(row.entries) })),
  };
}

function journeyReader(path: string): StoredRead {
  return (sql: string, ...values: (string | number)[]) => {
    using database = new DatabaseSync(path, { readOnly: true });
    return database.prepare(sql).all(...values);
  };
}

function storedWrites(read: StoredRead) {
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

function storedCommands(read: StoredRead) {
  return {
    runCommands: (runId: string, type: string) => read(`SELECT command_id, json_extract(payload_json,'$.result.state') AS state
      FROM command_audits WHERE json_extract(payload_json,'$.request.target.runId')=? AND json_extract(payload_json,'$.request.type')=?
      AND json_extract(payload_json,'$.request.family')='run'`, runId, type).map(row => ({ commandId: String(row.command_id), state: row.state })),
    startReceipts: () => read("SELECT command_id, payload_json FROM command_audits WHERE json_extract(payload_json,'$.request.family')='start'")
      .map(row => ({ commandId: String(row.command_id), payload: String(row.payload_json) })),
    startOutcomes: () => read(`SELECT json_extract(payload_json,'$.request.target.workflowId') AS workflow,
      json_extract(payload_json,'$.result.state') AS state, json_extract(payload_json,'$.result.code') AS code
      FROM command_audits WHERE json_extract(payload_json,'$.request.family')='start'`)
      .map(({ workflow, state, code }) => ({ workflow, state, code })),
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
    ...storedCommands(read),
    runDay(runId: string) {
      const [row] = read("SELECT local_day FROM runs WHERE id = ?", runId);
      assert.ok(typeof row?.local_day === "string");
      return row.local_day;
    },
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
    ...authorityObservation(read),
    notificationStatus: (id: string) => read("SELECT status FROM notifications WHERE id=?", id)[0]?.status,
    ...storedWrites(read),
  };
}

function restoreEarlierAbsence(path: string, writeIntentId: string) {
  using store = new DatabaseSync(path, { timeout: 5000 });
  const payload = store.prepare("SELECT payload_json FROM write_intents WHERE id=?").get(writeIntentId)?.payload_json;
  assert.ok(typeof payload === "string");
  const parked = WriteIntentRecordSchema.parse(JSON.parse(payload));
  assert.ok(parked.status === "parked" && parked.recheck === undefined);
  const { parkedCode: _code, message: _message, authorityReason: _reason, ...base } = parked;
  const retryable = WriteIntentRecordSchema.parse({ ...base, status: "retryable", resolvedAt: parked.updatedAt,
    settlement: { state: "operator-confirmed-absent", writeIntentId, generation: parked.generation, operator: "local-operator", confirmedAt: parked.updatedAt } });
  editStoredProof(store, undefined, "UPDATE write_intents SET status='retryable', payload_json=? WHERE id=? AND status='parked'", [JSON.stringify(retryable), writeIntentId]);
  return () => {
    using db = new DatabaseSync(path, { timeout: 5000 });
    editStoredProof(db, undefined, "UPDATE write_intents SET status='parked', payload_json=?, updated_at=? WHERE id=? AND status='retryable'", [payload, parked.updatedAt, writeIntentId]);
  };
}

function journeyLoader(controls: string, workflowFixture?: "synthetic-onboarding"): string {
  const loader = testProcessImport();
  if (workflowFixture === undefined) return loader;
  const preload = pathToFileURL(join(process.cwd(), "tests", "support", "helpers", "backend", "onboarding-journey-preload.mjs")).href;
  const combined = join(controls, "onboarding-journey-loader.mjs");
  writeFileSync(combined, `import ${JSON.stringify(loader)};
import ${JSON.stringify(preload)};
`, { mode: 0o600 });
  return pathToFileURL(combined).href;
}

function assistantCatalogControls(controls: string, enabled: boolean) {
  const setAssistantCatalog = (state: "initial" | "recovered") => writeFileSync(join(controls, "assistant-catalog"), state);
  if (enabled) setAssistantCatalog("initial");
  const assistantArgs = enabled ? ["--experimental-test-module-mocks", "--import", ASSISTANT_JOURNEY_IMPORT] : [];
  return { assistantArgs, setAssistantCatalog };
}

export type PrepareJourney = (profile: Awaited<ReturnType<typeof createBoundProfileFixture>>) => void | Promise<void>;

async function prepareJourneyProfile(cleanups: (() => Promise<void> | void)[], prepare: PrepareJourney | undefined) {
  const profile = await createBoundProfileFixture();
  cleanups.push(() => profile.close());
  await prepare?.(profile);
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(profile.workspace, name));
  await profile.closeController();
  return profile;
}

async function launchDashboard(cleanups: (() => Promise<void> | void)[], nodeArgs: string[], dashboardArgs: string[], env: NodeJS.ProcessEnv) {
  const output: string[] = [];
  const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let origin = "";
  const { child, stop } = await startOwnedChild({
    command: process.execPath,
    args: [...nodeArgs, DASHBOARD_CHILD, ...dashboardArgs],
    env,
    readyMs: scaledMs(60_000), stopMs: 5_000, skipTerm: true, expectedExit: 0,
    async ready(started) {
      started.once("close", (code, signal) => { exited.resolve({ code, signal }); });
      origin = await listeningOrigin(started, output);
    },
  }).catch((cause: unknown) => { throw new Error(`the dashboard did not start\n${output.join("")}`, { cause }); });
  const shutdown = async () => {
    try {
      child.kill("SIGINT");
      const expired = new Error("The dashboard did not close after SIGINT");
      await beforeDeadline(performance.now() + 30_000, expired, new AbortController(), async () => {
        assert.deepEqual(await exited.promise, { code: 0, signal: null }, output.join(""));
      });
    } finally {
      try { await stop(); }
      catch (error) {
        const diagnostics = output.join("").split("\n").filter(line => line.startsWith('{"journey'));
        if (diagnostics.length === 0) throw error;
        throw new Error([...new Set(diagnostics)].join("\n"), { cause: error });
      }
    }
  };
  let closing: Promise<void> | undefined;
  function close(mode?: "crash") {
    closing ??= mode === "crash" ? stop() : shutdown();
    return closing;
  }
  cleanups.push(close);
  return { session: { origin, output: () => output.join("") }, close };
}

export async function startDashboardJourneyProcess(cleanups: (() => Promise<void> | void)[],
  fault: "journey" | "fail-run-insert" | "refuse-retry" | "assistant-models" = "journey", capturedAt?: string,
  fixtures?: Readonly<{ workflow: "synthetic-onboarding" | undefined; prepare: PrepareJourney | undefined }>) {
  const workflowFixture = fixtures?.workflow;
  const profile = await prepareJourneyProfile(cleanups, fixtures?.prepare);
  const controls = mkdtempSync(join(tmpdir(), "relay-journey-"));
  cleanups.push(() => { rmSync(controls, { recursive: true, force: true }); });
  const loader = journeyLoader(controls, workflowFixture);
  const { assistantArgs, setAssistantCatalog } = assistantCatalogControls(controls, fault === "assistant-models");
  const worker = journeyWorkerControls(controls);
  worker.releaseSearch();
  const launch = () => launchDashboard(cleanups,
    ["--conditions=development", "--import", loader, ...assistantArgs],
    [profile.workspace, controls, fault, ...(capturedAt === undefined ? [] : [capturedAt])],
    credentialKeychainTestEnvironment(workflowFixture === undefined ? process.env : { ...process.env, RELAY_TEST_PROCESS_IMPORT: loader }));
  let running = await launch();
  const failure = join(controls, "fail-ucpath");
  return { ...running.session, setAssistantCatalog, onboarding: onboardingControls(controls), contact: contactControls(controls),
    stored: storedRows(profile.path), worker, ucpath: journeyUcpathControls(controls),
    restart: async (mode?: "crash") => {
      await running.close(mode);
      running = await launch();
      return running.session;
    },
    restoreEarlierAbsence(writeIntentId: string, when: "queued" | "now") {
      if (when === "queued") writeFileSync(join(controls, "queued-absence"), writeIntentId);
      else cleanups.push(restoreEarlierAbsence(profile.path, writeIntentId));
    },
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
