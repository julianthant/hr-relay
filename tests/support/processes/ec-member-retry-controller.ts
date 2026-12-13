import { unusedWorkerPool } from "../helpers/backend/unused-worker-pool.js";
import { DatabaseSync } from "node:sqlite";
import { Session } from "node:inspector/promises";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { FakeKeyringEntry } from "../helpers/credential-keychain-fake.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { createCommandKernel } from "../../../src/backend/runs/commands/command-kernel.js";
import { RunRecordService } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { reconcileStartupCrash } from "../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { RuntimeLifetimeLock } from "../../../src/backend/storage/admission/lifetime-lock.js";
import { acquireEntrypointAdmission } from "../../../src/backend/storage/admission/bootstrap-admission.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { createCredentialStore } from "../../../src/backend/storage/configuration/credential-store.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { z } from "zod";
import { workflowModuleOf, childWorkflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../fixtures/intake-kernel-seams.js";

const [role, mode, serialized] = process.argv.slice(2);
if ((role !== "owner" && role !== "successor") || mode === undefined || serialized === undefined) {
  throw new Error("EC retry controller requires a role, crash mode, and fixture data");
}
const boundary = mode.replace(/-failed$/u, "");
const phase = (name: string) => { process.stderr.write(`EC phase ${role}:${name} ${Math.round(performance.now())}\n`); };
phase("loaded");
const ProfileSchema = z.object({ nodes: z.array(z.object({ id: z.number(), callFrame: z.object({ functionName: z.string(), url: z.string(), lineNumber: z.number() }),
  children: z.array(z.number()).optional() })), samples: z.array(z.number()), timeDeltas: z.array(z.number()) });
const profiler = new Session();
async function startProfile() {
  profiler.connect();
  await profiler.post("Profiler.enable");
  await profiler.post("Profiler.start");
}
function frameLabel(frame: { functionName: string; url: string; lineNumber: number }) {
  const at = frame.url.includes("/src/") ? frame.url.slice(frame.url.indexOf("/src/") + 1) : frame.url.split("/").slice(-2).join("/");
  return `${frame.functionName === "" ? "(anonymous)" : frame.functionName} ${at}:${String(frame.lineNumber + 1)}`;
}
function topTotals(totals: Map<string, number>, count: number) {
  return [...totals].sort((left, right) => right[1] - left[1]).slice(0, count);
}
async function emitProfile() {
  const { profile } = z.object({ profile: ProfileSchema }).parse(await profiler.post("Profiler.stop"));
  const byId = new Map(profile.nodes.map(node => [node.id, node]));
  const parents = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
  const self = new Map<string, number>(), inclusive = new Map<string, number>(), files = new Map<string, number>();
  profile.samples.forEach((id, index) => {
    const micros = profile.timeDeltas[index] ?? 0, node = byId.get(id);
    if (node === undefined) return;
    self.set(frameLabel(node.callFrame), (self.get(frameLabel(node.callFrame)) ?? 0) + micros);
    const file = node.callFrame.url === "" ? "(native)" : node.callFrame.url;
    files.set(file, (files.get(file) ?? 0) + micros);
    const seen = new Set<string>();
    for (let current: number | undefined = id; current !== undefined; current = parents.get(current)) {
      const frame = byId.get(current)?.callFrame;
      if (frame === undefined || !frame.url.includes("/src/")) continue;
      const label = frameLabel(frame);
      if (seen.has(label)) continue;
      seen.add(label);
      inclusive.set(label, (inclusive.get(label) ?? 0) + micros);
    }
  });
  for (const [kind, totals, count] of [["self", self, 25], ["file", files, 15], ["src", inclusive, 40]] as const) {
    for (const [label, micros] of topTotals(totals, count)) process.stderr.write(`EC profile ${kind} ${String(Math.round(micros / 1000))}ms ${label}\n`);
  }
}
async function send(value: unknown) {
  await new Promise<void>((resolve, reject) => process.send?.(value, error => error ? reject(error) : resolve()));
}

if (role === "owner") {
  const { createEmergencyContactRetryWorld, MemberStageTemplateSchema } = await import("../helpers/backend/emergency-contact-retry-world.js");
  const world = createEmergencyContactRetryWorld();
  phase("imported");
  let armed = false;
  const f = await world.reopenTemplate(MemberStageTemplateSchema.parse(JSON.parse(serialized)), { onFencedSave: () => {
    if (armed && boundary === "fence") process.kill(process.pid, "SIGKILL");
  } });
  phase("reopened");
  f.control.failAccounting = mode.endsWith("-failed");
  await f.canonical.execute(f.parentRun, new AbortController().signal);
  phase("executed");
  const parent = f.current(); assert.ok(parent.completion);
  const receipt = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors: [f.root.descriptor] }).ensureReceipt(parent.envelope.runId);
  const failed = f.children().find(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed"); assert.ok(failed);
  const request = f.runCommand("retry", failed);
  const source = f.database.authority.runResults.get(parent.envelope.runId); assert.ok(source);
  const retained = () => {
    const raw = new DatabaseSync(f.path, { readOnly: true });
    try {
      return { retainedResults: raw.prepare("SELECT settlement_version,payload_json,terminal_run_json FROM run_results WHERE run_id=? ORDER BY settlement_version").all(parent.envelope.runId),
        retainedReceipts: raw.prepare("SELECT id,payload_json FROM run_receipts WHERE run_id=? ORDER BY id").all(parent.envelope.runId) };
    } finally { raw.close(); }
  };
  const info = { workspace: f.harness.authority.profile.workspace, profileId: f.admission.profileBinding.profileId, path: f.path,
    keychain: FakeKeyringEntry.snapshot(), parentId: parent.envelope.runId, originalVersion: parent.completion.expectedVersion + 1,
    originalResult: canonicalJsonStringify(source), originalEnvelope: canonicalJsonStringify(parent.envelope),
    receiptId: receipt.receiptId, originalReceipt: canonicalJsonStringify(receipt), failedId: failed.envelope.runId,
    request, now: f.clock.now().toISOString(), ...retained() };
  await send(info);
  phase("evidence-sent");
  if (mode === "settlement") await startProfile();
  if (boundary === "before-commit") {
    const transaction = f.database.withAuthorityTransaction.bind(f.database);
    f.database.withAuthorityTransaction = work => transaction(repositories => {
      const result = work(repositories);
      if (repositories.commandAudits.findByCommand(request.commandId)?.result.state === "applied") process.kill(process.pid, "SIGKILL");
      return result;
    });
  }
  assert.equal(f.canonical.kernel.execute(request).state, "applied");
  phase("retry-applied");
  armed = true;
  f.hooks.onTransactionSettled = () => { if (boundary === "commit") process.kill(process.pid, "SIGKILL"); };
  if (boundary === "fence" || boundary === "commit" || boundary === "resume" || boundary === "resume-rollback" || boundary === "settlement" || boundary === "parent-requested") {
    assert.equal((await f.canonical.step(f.parentRun, new AbortController().signal)).outcome.state,
      boundary === "settlement" || boundary === "parent-requested" ? "failed" : "done");
    phase("retry-stepped");
    if (boundary === "resume-rollback") {
      const resume = f.runCommand("resume", f.current());
      await send({ ...info, resume });
      const transaction = f.database.withAuthorityTransaction.bind(f.database);
      f.database.withAuthorityTransaction = work => transaction(repositories => {
        const result = work(repositories);
        if (repositories.commandAudits.findByCommand(resume.commandId)?.result.state === "applied") process.kill(process.pid, "SIGKILL");
        return result;
      });
      assert.equal(f.canonical.kernel.execute(resume).state, "applied");
      throw new Error("Resume rollback boundary did not terminate its owner");
    }
    if (boundary !== "fence" && boundary !== "commit") assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state, "applied");
    phase("resume-applied");
  }
  if (boundary === "parent-requested") {
    const next = f.children().find(run => run.envelope.retryOf !== undefined); assert.ok(next);
    f.hooks.onSpan = event => {
      if (event.t === "span.ended" && event.kind === "task" && event.outcome === "done"
        && event.spanPath.includes("/read-result") && event.runId === parent.envelope.runId) {
        assert.equal(f.canonical.kernel.execute(f.runCommand("retry", next)).state, "applied");
        assert.equal(f.current().pause?.state, "requested");
        process.kill(process.pid, "SIGKILL");
      }
    };
    await f.canonical.step(f.parentRun, new AbortController().signal);
    throw new Error("parent accounting crash boundary was not reached");
  }
  if (boundary === "settlement") {
    f.control.failAccounting = false;
    assert.equal((await f.canonical.step(f.parentRun, new AbortController().signal)).outcome.state, "done");
    phase("settlement-accounted");
    const receipts = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors: [f.root.descriptor] });
    receipts.ensureReceipt(parent.envelope.runId);
    phase("settlement-receipt");
    const next = f.children().find(run => run.envelope.retryOf !== undefined && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed"); assert.ok(next);
    assert.equal(f.canonical.kernel.execute(f.runCommand("retry", next)).state, "applied");
    assert.equal((await f.canonical.step(f.parentRun, new AbortController().signal)).outcome.state, "done");
    phase("second-retry-stepped");
    assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state, "applied");
    assert.equal((await f.canonical.step(f.parentRun, new AbortController().signal)).outcome.state, "done");
    phase("second-resume-stepped");
    receipts.ensureReceipt(parent.envelope.runId);
    assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1,1]);
  }
  if (mode === "settlement") await emitProfile();
  await send({ ...info, ...retained() });
  phase("crashing");
  process.kill(process.pid, "SIGKILL");
  throw new Error("EC retry controller did not terminate at its requested boundary");
} else {
  const info = z.object({ workspace: z.string(), profileId: z.string(), path: z.string(), keychain: z.array(z.tuple([z.string(), z.string()])),
    parentId: z.string(), originalVersion: z.number(), originalResult: z.string(), originalEnvelope: z.string(), receiptId: z.string(), originalReceipt: z.string(),
    failedId: z.string(), request: CommandRequestSchema, resume: CommandRequestSchema.optional(), now: z.string(),
    retainedResults: z.array(z.object({ settlement_version: z.number(), payload_json: z.string(), terminal_run_json: z.string() })),
    retainedReceipts: z.array(z.object({ id: z.string(), payload_json: z.string() })) }).parse(JSON.parse(serialized));
  phase("parsed");
  FakeKeyringEntry.import(info.keychain);
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  const machine = acquireEntrypointAdmission(info.workspace, "exclusive", lifetime), admission = machine.profiles.admitProfile(info.profileId);
  const clock = manualClock(new Date(info.now));
  const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
  const database = AuthorityDatabase.open(admission, { path: info.path, busyTimeoutMs: 250, migrationOwner: "ec-retry-successor" }, clock,
    undefined, undefined, undefined, credentials);
  phase("admitted-open");
  const modules = [workflowModuleOf("emergency-contact"), childWorkflowModuleOf("emergency-contact", "emergency-contact-member")];
  const resolve = (id: string) => modules.find(module => module.descriptor.id === id)?.descriptor;
  const unused = (): never => { throw new Error("crash replay cannot execute effects"); };
  const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID }, resolveDescriptor: resolve, publishQueued: unused });
  try {
    const old = database.authority.runResults.getSettlement(info.parentId, info.originalVersion); assert.ok(old);
    assert.equal(canonicalJsonStringify(old.result), info.originalResult);
    assert.equal(canonicalJsonStringify(database.authority.evidenceReceipts.get(info.receiptId)), info.originalReceipt);
    const parent = database.authority.runs.get(info.parentId); assert.ok(parent);
    assert.equal(canonicalJsonStringify(parent.envelope), info.originalEnvelope);
    const replacements = database.authority.runs.listChildren(info.parentId).filter(run => run.envelope.retryOf === info.failedId);
    const checkWriteRecovery = (replacement: (typeof replacements)[number]) => {
      const intents = database.authority.writeIntents.listByRun(replacement.envelope.runId);
      if (boundary === "fence" || boundary === "commit") {
        assert.equal(intents[0]?.status, boundary === "commit" ? "committed" : "attempting");
        reconcileStartupCrash({ machine, admission, database, lifecycle, clock, lock: lifetime });
        const recovered = database.authority.runs.get(replacement.envelope.runId);
        if (boundary === "fence") assert.equal(recovered?.lifecycle.state, "parked-write");
        else assert.ok(recovered?.lifecycle.state === "terminal" && recovered.lifecycle.outcome === "failed");
      }
    };
    const checkParentRecovery = (replacement: (typeof replacements)[number]) => {
      if (boundary === "resume") {
        assert.equal(parent.pause, undefined);
        assert.equal(parent.envelope.continuation, undefined);
        assert.equal(database.authority.dependencies.readiness(info.parentId, "join").state, "ready");
      }
      if (boundary === "resume-rollback") {
        assert.ok(info.resume);
        assert.equal(database.authority.commands.get(info.resume.commandId)?.commandId, info.resume.commandId);
        assert.equal(database.authority.commandAudits.findByCommand(info.resume.commandId), undefined);
        assert.equal(parent.pause?.state, "paused");
        assert.equal(parent.envelope.continuation, undefined);
        assert.notEqual(database.authority.dependencies.readiness(info.parentId, "join").state, "ready");
      }
      if (boundary === "parent-requested") {
        assert.equal(parent.pause?.state, "requested");
        const queued = database.authority.runs.listChildren(info.parentId).find(run => run.envelope.retryOf === replacement.envelope.runId); assert.ok(queued);
        assert.equal(queued.lifecycle.state, "queued");
        reconcileStartupCrash({ machine, admission, database, lifecycle, clock, lock: lifetime });
        const recovered = database.authority.runs.get(info.parentId); assert.ok(recovered?.lifecycle.state === "terminal" && recovered.lifecycle.outcome === "failed");
        assert.equal(database.authority.runs.get(queued.envelope.runId)?.lifecycle.state, "queued");
        assert.notEqual(database.authority.dependencies.readiness(info.parentId, "join").state, "ready");
      }
    };
    const checkReplay = (replacement: (typeof replacements)[number]) => {
      const before = canonicalJsonStringify({ runs: database.authority.runs.listChildren(info.parentId), intents: database.authority.writeIntents.listByRun(replacement.envelope.runId) });
      const kernel = createCommandKernel({ authority: database, lifecycle, clock, ids: { uuid: randomUUID }, appVersion: "0.1.0", descriptors: { resolve },
        configIdentity: UNSTORED_CONFIG_IDENTITY, intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
        writeResolution: { recheck: unused, resolveAbsent: unused }, workerRuntime: { pool: unusedWorkerPool(unused) } });
      assert.equal(kernel.execute(info.request).state, "already-applied");
      if (boundary === "commit") {
        const recovered = database.authority.runs.get(replacement.envelope.runId); assert.ok(recovered);
        assert.equal(kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "run-detail", requestedBy: "local-operator",
          requestedAt: clock.now().toISOString(), target: { runId: recovered.envelope.runId, expectedVersion: recovered.version } }).state, "rejected");
      }
      assert.equal(canonicalJsonStringify({ runs: database.authority.runs.listChildren(info.parentId), intents: database.authority.writeIntents.listByRun(replacement.envelope.runId) }), before);
      assert.equal(canonicalJsonStringify(database.authority.runResults.getSettlement(info.parentId, info.originalVersion)?.result), info.originalResult);
    };
    if (boundary === "before-commit") {
      assert.equal(replacements.length, 0);
      assert.equal(database.authority.commands.get(info.request.commandId)?.commandId, info.request.commandId);
      assert.equal(database.authority.commandAudits.findByCommand(info.request.commandId), undefined);
      assert.equal(parent.lifecycle.state, "terminal");
    } else {
      assert.equal(replacements.length, 1);
      const replacement = replacements[0]; assert.ok(replacement);
      checkWriteRecovery(replacement);
      checkParentRecovery(replacement);
      checkReplay(replacement);
    }
    for (const row of info.retainedResults) {
      const settled = database.authority.runResults.getSettlement(info.parentId, row.settlement_version); assert.ok(settled);
      assert.equal(canonicalJsonStringify(settled.result), row.payload_json);
      assert.equal(canonicalJsonStringify(settled.run), row.terminal_run_json);
    }
    for (const row of info.retainedReceipts) assert.equal(canonicalJsonStringify(database.authority.evidenceReceipts.get(row.id)), row.payload_json);
    phase("checked");
    await send({ observed: true });
  } finally { database.close(); admission.release(); machine.release(); await lifetime.close(); }
}
