import type { z } from "zod";
import { LogoutOperationSchema } from "../../../../src/models/profiles/profile.js";
import assert from "node:assert/strict";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";

export function assertStoppedLogoutSnapshot(machine: RuntimeAdmission, child: RuntimeAdmission, operation: z.infer<typeof LogoutOperationSchema>) {
  const restore = machine.machine.acquireOfflineMaintenance();
  try {
    assert.throws(() => machine.logout.forStoppedLogoutSettlement(child, LogoutOperationSchema.parse({ ...operation, operationId: randomUUID() }), restore));
    const stopped = machine.logout.forStoppedLogoutSettlement(child, operation, restore);
    try {
      assert.throws(() => stopped.checks.assertCredentialRead(), /profile-settlement-credential-read-refused/u);
      const copy = stopped.logout.capturePendingLogoutSnapshot();
      try {
        copy.admission.checks.assertReadOnlyAuthorityDatabase(copy.snapshot.path);
        assert.notEqual(copy.snapshot.path, join(child.stateRoot, "state.db"));
      } finally { copy.dispose(); }
      restore.release();
      assert.throws(() => stopped.logout.capturePendingLogoutSnapshot(), /offline-maintenance-unissued/u);
    } finally { stopped.release(); }
  } finally { restore.release(); }
}
