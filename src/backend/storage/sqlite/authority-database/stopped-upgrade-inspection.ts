import type { Clock } from "../../../../rules/time/clock.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { withOperationProof } from "../../configuration/credential-safe-file.js";
import { readIntPragma } from "../authority-connection.js";
import { inspectNativeAuthority } from "../authority-inspection.js";
import { requireStoppedUpgradeSource, withDirectReaderAdmission } from "../authority-stopped-reads.js";
import { withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";

type StoppedSource = Readonly<{ admission: RuntimeAdmission; path: string; processLockRoot: string; clock: Clock }>;

function inspectStoppedUpgrade(input: StoppedSource & { snapshotLifetime?: "operation" | "reader" }) {
  const { admission, path, processLockRoot, clock, snapshotLifetime = "operation" } = input;
  return withDirectReaderAdmission(admission, () => withOperationProof(() => {
    requireStoppedUpgradeSource(admission, path, processLockRoot, clock, true);
    return withReadonlyAuthoritySnapshot(path, database => inspectNativeAuthority(database, readIntPragma(database, "user_version")), undefined, snapshotLifetime);
  }));
}

export const stoppedUpgradeInspection = { inspectStoppedUpgrade };
