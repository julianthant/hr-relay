import { dirname, isAbsolute, join, resolve } from "node:path";
import type { createReadonlyAuthoritySnapshot } from "../../sqlite/readonly-authority-snapshot.js";
import type { RuntimeAdmission } from "../admission.js";
import { prepareVerifiedReadOnlyCopy } from "../copy-verifier.js";
import { recordOf, within, type AdmissionRecord, type IssueAdmission } from "./admission-record.js";
import { readLaneFacet } from "./liveness-scope.js";
import { stoppedControlBackupPath } from "./path-checks.js";

type Snapshot = ReturnType<typeof createReadonlyAuthoritySnapshot>;
type CopyRequest = Readonly<{ path: string; expectedSha256: string | undefined; snapshot?: Snapshot }>;

const UpgradeCopyName = /^(?:\.authority-[0-9a-f-]{36}\.sqlite\.tmp|authority-g\d+-\d+-[0-9a-f-]{36}(?:\.shutdown|\.session)?\.sqlite)$/u;

function assertUpgradeCopyPath(r: AdmissionRecord, path: string): void {
  if (r.readyUpgrade !== undefined && (r.readyUpgrade.copyPath !== undefined
    || !isAbsolute(path) || resolve(path) !== path
    || dirname(resolve(path)) !== join(r.stateRoot, "backups", "authority")
    || !UpgradeCopyName.test(resolve(path).slice(dirname(resolve(path)).length + 1)))) throw new Error("profile-stopped-upgrade-copy-refused");
}

function copyScope(r: AdmissionRecord) {
  if (r.readyUpgrade !== undefined) return "profile-ready-upgrade";
  if (r.scope === "profile-pending-logout-inventory") return "profile-pending-logout-inventory";
  return r.scope === "synthetic" || r.scope === "synthetic-verified-copy" ? "synthetic-verified-copy" : "verified-copy";
}

function issueCopy(self: RuntimeAdmission, issue: IssueAdmission, checked: string, assertHeld: () => void): RuntimeAdmission {
  assertHeld();
  const r = recordOf(self);
  const roots = { stateRoot: r.stateRoot, artifactRoot: r.artifactRoot, authorityDatabasePaths: [checked] };
  if (r.scope === "stopped-control-inventory") return issue({ authority: { assertHeld, readInstallationContext: () => self.readInstallationContext(), release() {} },
    ...roots, scope: "stopped-control-inventory", mode: r.mode, locator: r.locator, binding: self.profileBinding });
  const bound = r.pendingLogout !== undefined || r.readyUpgrade !== undefined;
  return issue({ authority: { assertHeld, release() {} }, ...roots, scope: copyScope(r), mode: r.mode,
    ...(bound ? { locator: r.locator, binding: r.profileBinding, profileParent: r.profileParent } : {}),
    ...(r.pendingLogout === undefined ? {} : { pendingLogout: { ...r.pendingLogout, copyPath: checked } }),
    ...(r.readyUpgrade === undefined ? {} : { readyUpgrade: { ...r.readyUpgrade, copyPath: checked } }) });
}

function assertCopyRequest(self: RuntimeAdmission, r: AdmissionRecord, request: CopyRequest): void {
  const { path, expectedSha256, snapshot } = request;
  if (snapshot !== undefined) {
    self.logout.assertPendingLogoutSettlementDatabase(join(r.stateRoot, "state.db"));
    if (snapshot.path !== path) throw new Error("profile-logout-inspection-copy-refused");
    snapshot.assertUnchanged();
  }
  assertUpgradeCopyPath(r, path);
  if (r.pendingLogout?.copyPath !== undefined) throw new Error("profile-pending-logout-copy-delegation-refused");
  if (r.scope === "adoption-initialization") throw new Error("runtime-admission: fresh initialization cannot delegate copy authority");
  if (expectedSha256 === undefined ? snapshot === undefined : !/^[0-9a-f]{64}$/u.test(expectedSha256)) {
    throw new Error("runtime-admission: invalid copy digest");
  }
}

function assertCopyLocation(self: RuntimeAdmission, r: AdmissionRecord, checked: string, snapshot: Snapshot | undefined): void {
  const outside = !within(r.stateRoot, checked) && !stoppedControlBackupPath(self, checked);
  if (r.scope === "stopped-control-inventory" && outside) throw new Error("profile-control-upgrade-copy-path-refused");
  if (snapshot === undefined && outside) self.checks.assertExclusive();
}

function prepareCopyAdmission(self: RuntimeAdmission, issue: IssueAdmission, request: CopyRequest) {
  const { path, expectedSha256, snapshot } = request;
  self.assertReadable();
  const r = recordOf(self);
  assertCopyRequest(self, r, request);
  const checked = resolve(path);
  assertCopyLocation(self, r, checked, snapshot);
  const verification = prepareVerifiedReadOnlyCopy(checked, expectedSha256, { assertReadable: () => self.assertReadable(),
    assertSnapshotUnchanged: snapshot === undefined ? undefined : () => snapshot.assertUnchanged() }, within);
  return { ...verification, issue: (assertHeld: () => void) => issueCopy(self, issue, checked, assertHeld) };
}

export function verifiedCopy(self: RuntimeAdmission, issue: IssueAdmission, request: CopyRequest): RuntimeAdmission {
  const copy = prepareCopyAdmission(self, issue, request);
  return copy.issue(copy.verifySync);
}

function verifiedReadOnlyCopy(self: RuntimeAdmission, issue: IssueAdmission, path: string, expectedSha256: string): RuntimeAdmission {
  if (recordOf(self).pendingLogout !== undefined) throw new Error("profile-pending-logout-copy-delegation-refused");
  return verifiedCopy(self, issue, { path, expectedSha256 });
}

async function verifiedReadOnlyCopyAsync(self: RuntimeAdmission, issue: IssueAdmission, path: string, expectedSha256: string): Promise<RuntimeAdmission> {
  if (recordOf(self).pendingLogout !== undefined) throw new Error("profile-pending-logout-copy-delegation-refused");
  const copy = await self.machine.withDashboardReadProof(() => prepareCopyAdmission(self, issue, { path, expectedSha256 }));
  const assertHeld = await self.machine.withDashboardReadProof(copy.verifyAsync);
  return self.machine.withDashboardReadProof(() => copy.issue(assertHeld));
}

export type AdmissionCopies = ReturnType<typeof createCopies>;

export function createCopies(self: RuntimeAdmission, issue: IssueAdmission) {
  const copies = {
    verifiedReadOnlyCopy: (path: string, expectedSha256: string) => verifiedReadOnlyCopy(self, issue, path, expectedSha256),
    verifiedReadOnlyCopyAsync: (path: string, expectedSha256: string) => verifiedReadOnlyCopyAsync(self, issue, path, expectedSha256),
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(copies) : copies);
}
