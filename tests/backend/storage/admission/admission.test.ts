import { testProcessImport } from "../../../support/compiled-process.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { runtimeLifetimeLock } from "../../../support/helpers/backend/runtime-lifetime.js";
import { randomUUID } from "node:crypto";
import { createBoundProfileFixture, initializeAdmissionFixture, fixtureAdmission, releaseAdmissionFixture } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync,readdirSync,realpathSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { acquireExclusiveRuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { pendingDiagnosticArtifacts,reclaimDiagnosticStages } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";

const sourceUrl = (relative: string) => new URL(relative, import.meta.url).href;
function child(source: string, lifetime: RuntimeLifetimeLock) {
  const process = spawn(globalThis.process.execPath, ["--import", testProcessImport(), "--input-type=module", "-e", source, String(lifetime.port)], { cwd: fileURLToPath(new URL("../../../../", import.meta.url)), stdio: ["ignore", "pipe", "pipe", "ipc"] });
  assert.ok(process.stdout && process.stderr);
  let stdout = "", stderr = "";
  process.stdout.on("data", bytes => { stdout += String(bytes); });
  process.stderr.on("data", bytes => { stderr += String(bytes); });
  const exited = new Promise<void>((resolve, reject) => {
    process.once("error", reject);
    process.once("close", (code, signal) => code === 0 || signal === "SIGKILL" ? resolve() : reject(new Error(`child failed ${code}: ${stderr}`)));
  });
  void (async () => { await lifetime.share(process); })().catch(error => { process.kill("SIGKILL"); process.emit("error", error); });
  return { process, output: process.stdout, exited, stdout: () => stdout };
}

it.each(["ordinary", "pinned"] as const)("keeps a killed %s publisher witness across restart and requires actual stopped exclusive cleanup", async retention => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "diagnostic-crash-")));
  const lifetime = await runtimeLifetimeLock();
  const initial = acquireEntrypointAdmission(root, "exclusive", lifetime);
  const artifactRoot = initial.artifactRoot;
  const admittedInventory = readdirSync(artifactRoot).sort();
  initial.release();
  let publisher: ReturnType<typeof child> | undefined;
  try {
    publisher = child(`import { acquireSharedRuntimeAdmission } from ${JSON.stringify(sourceUrl("../../../../src/backend/storage/admission/admission.ts"))};
      import { createContentAddressedArtifactWriter } from ${JSON.stringify(sourceUrl("../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.ts"))};
      import { WorkerRuntimeLifetimeLock } from ${JSON.stringify(sourceUrl("../../../../src/backend/storage/admission/lifetime-lock.ts"))};
      const lifetime = await WorkerRuntimeLifetimeLock.receive(Number(process.argv[1]), () => process.exit(1));
      const admission=acquireSharedRuntimeAdmission(${JSON.stringify(root)}, lifetime);
      const writer=createContentAddressedArtifactWriter({admission});
      const stage=await writer.stageDiagnostic(Buffer.from('owned crash bytes'),{mediaType:'application/json'},${JSON.stringify(retention)});
      stage.publish(); process.stdout.write('published'); setInterval(()=>{},1000);`, lifetime);
    await new Promise<void>((resolve, reject) => { publisher?.output.on("data", () => resolve()); publisher?.process.once("exit", () => reject(new Error("publisher exited before witness"))); });
    assert.throws(() => acquireExclusiveRuntimeAdmission(root, lifetime), /runtime-lifetime-owned-children-unclosed/u);
    publisher.process.kill("SIGKILL"); await publisher.exited;
    const admission = acquireExclusiveRuntimeAdmission(root, lifetime);
    try {
      const pending = pendingDiagnosticArtifacts(admission); assert.equal(pending.length, 1);
      assert.equal(readdirSync(artifactRoot).length, admittedInventory.length + 2);
      const before = readdirSync(artifactRoot).sort();
      assert.equal(reclaimDiagnosticStages(admission, () => false), retention === "ordinary" ? 1 : 0);
      assert.deepEqual(readdirSync(artifactRoot).sort(), retention === "ordinary" ? admittedInventory : before);
      assert.equal(pendingDiagnosticArtifacts(admission).length, retention === "ordinary" ? 0 : 1);
    } finally { admission.release(); }
  } finally { publisher?.process.kill("SIGKILL"); if (publisher !== undefined) await publisher.exited; rmSync(root, { recursive: true, force: true }); }
});

it("delegates stopped-stage installation context only while its exclusive parent is live", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "orphan-staged-admission-")));
  initializeAdmissionFixture(workspace, await runtimeLifetimeLock());
  const shared = fixtureAdmission(workspace);
  assert.throws(() => shared.checks.assertExclusive(), /exclusive offline admission required/u);
  releaseAdmissionFixture(workspace);
  const profile = await createBoundProfileFixture({ workspace });
  const parent = profile.admission;
  const staged = parent.stopped.stoppedStagedAuthority(join(parent.stateRoot, `.restore-${randomUUID()}.sqlite.tmp`));
  try {
    assert.deepEqual(staged.readInstallationContext(), parent.readInstallationContext());
    assert.equal(staged.readInstallationContext()?.workspace, workspace);
    parent.release();
    assert.throws(() => staged.readInstallationContext(), /missing or released admission/u);
  } finally { staged.release(); await profile.close(); }
});
