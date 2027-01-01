import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { requireStoreWitness } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { readFixedLayoutIntent } from "../../../../src/backend/storage/maintenance/fixed-layout.js";
import { legacyLayoutFiles, type checkCompletedRestart } from "../../../support/fixtures/storage/fixed-layout-predecessor.js";

type Restart = Parameters<typeof checkCompletedRestart>[2];

export async function checkSettledWitnessLock(target: string, run: Restart) {
  const layout = readFixedLayoutIntent(target);
  const plan = layout?.profiles[0];
  assert.ok(layout && plan);
  const files = legacyLayoutFiles(target, plan.profileId, DatabaseSync);
  const store = { ...files, binding: { installationId: layout.installationId, profileId: plan.profileId } };
  const settled = requireStoreWitness(store, files.path);
  writeFileSync(files.lock, JSON.stringify({ nonce: randomUUID() }), { mode: 0o600 });
  const before = run.evidence();
  await run.renew();
  await run.start();
  assert.deepEqual(run.evidence(), before);
  await initializeRegisteredPersonStores(target, run.lifetime(), { primaryDisplay: null });
  assert.equal(existsSync(files.lock), false);
  assert.deepEqual(requireStoreWitness(store, files.path), settled);
}
