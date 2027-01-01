import assert from "node:assert/strict";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { vi } from "vitest";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { readAuthorityRestoreJournal } from "../../../../src/backend/storage/admission/installation-recovery.js";
import type { checkCompletedRestart, legacyLayoutFiles } from "./fixed-layout-predecessor.js";

type Restart = Parameters<typeof checkCompletedRestart>[2];
type Files = ReturnType<typeof legacyLayoutFiles>;

async function interruptRestore(point: string, target: string, files: Files, repair: () => Promise<void>) {
  const journal = join(files.control, "journal.json"), beforeReplacement = point === "restore lock interrupted";
  const unlink = fs.unlinkSync, fault = beforeReplacement ? files.lock : journal;
  let interrupted = false;
  const interrupt = vi.spyOn(fs, "unlinkSync").mockImplementation(path => {
    if (String(path) === fault && existsSync(journal)) {
      interrupted = true;
      throw new Error("hold restore journal");
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  try {
    await repair().catch(error => {
      if (!existsSync(journal)) throw error;
    });
  } finally {
    interrupt.mockRestore();
    syncBuiltinESMExports();
  }
  assert.equal(interrupted, true);
  const retained = readAuthorityRestoreJournal(target);
  assert.ok(retained);
  assert.equal(retained.invalidation === undefined, beforeReplacement);
  assert.equal(existsSync(files.lock), beforeReplacement);
  assert.equal(existsSync(files.path), !beforeReplacement);
}

export async function checkLaterRestore(point: string, target: string, run: Restart, files: Files) {
  const repair = () => initializeRegisteredPersonStores(target, run.lifetime(), { primaryDisplay: null });
  if (point === "restore interrupted" || point === "restore lock interrupted") {
    await interruptRestore(point, target, files, repair);
    await run.renew();
    const before = run.evidence();
    await run.start();
    assert.deepEqual(run.evidence(), before);
  }
  await repair();
  assert.equal(existsSync(join(files.control, "journal.json")), false);
  assert.equal(existsSync(files.lock), false);
  assert.ok(existsSync(files.path));
}
