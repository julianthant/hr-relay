import { resolve } from "node:path";
import type { ProfilePublicationRead } from "../installation.js";
import type { RuntimeAdmission } from "../admission.js";
import { recordOf } from "./admission-record.js";

/** The only members a dashboard read lane answers; every other member, present or future, refuses. */
export const READ_LANE_MEMBERS: ReadonlySet<string> = new Set(["assertLive", "assertReadable", "assertProfileRuntime", "assertAuthorityDatabase",
  "assertReadOnlyAuthorityDatabase", "assertCheckpointOnlyDatabase", "assertAuthorityOpenMode", "assertStorageRootsSafe", "profileBinding", "stateRoot",
  "retainSourceClosure", "release"]);

export class ReadLaneWriteRefusedError extends Error {
  readonly code = "read-lane-write-refused";
  constructor(readonly member: string) { super("read-lane-write-refused"); this.name = "ReadLaneWriteRefusedError"; }
}

/** A read lane's facet: members outside the read-lane set refuse, exactly as the class's own members do. */
export function readLaneFacet<T extends object>(facet: T): T {
  const lane: Record<string, unknown> = {};
  for (const [member, value] of Object.entries(facet)) lane[member] = READ_LANE_MEMBERS.has(member) ? value : () => { throw new ReadLaneWriteRefusedError(member); };
  // shortcut: same keys as T with refusers in place of withheld members; upgrade if a facet gains a non-function member.
  return Object.freeze(lane) as T;
}

export function assertCurrentProfileAccess(self: RuntimeAdmission, publication?: ProfilePublicationRead): void {
  const r = recordOf(self);
  if (r.authority.assertProfileRuntime === undefined) throw new Error("profile-runtime-authority-unavailable");
  if (publication === undefined) self.lifetime.assertRuntimeAvailable();
  else {
    if (r.released || r.scope !== "profile-initialization" || r.profileParent === undefined) throw new Error("profile-credential-key-stage-owner-mismatch");
    r.profileParent.lifetime.assertRuntimeAvailable();
  }
  r.authority.assertProfileRuntime(publication);
}

export function assertExclusive(self: RuntimeAdmission): void {
  const r = recordOf(self);
  self.assertLive();
  if (r.flatBackup !== undefined) throw new Error("flat-backup-exclusive-refused");
  if (r.scope === "stopped-control-inventory" || r.scope === "stopped-incomplete-profile-inventory") throw new Error("profile-control-upgrade-write-refused");
  if (r.readyUpgrade !== undefined) throw new Error("profile-stopped-upgrade-exclusive-refused");
  if (r.scope === "profile-pending-logout-inventory") throw new Error("profile-pending-logout-write-refused");
  if (r.mode !== "exclusive" && r.mode !== "synthetic") throw new Error("runtime-admission: exclusive offline admission required");
}

export function assertCredentialRead(self: RuntimeAdmission): void {
  const r = recordOf(self);
  self.assertLive();
  if (r.scope === "profile-layout") throw new Error("fixed-layout-credential-read-refused");
  if (r.scope === "stopped-control-inventory" || r.scope === "stopped-incomplete-profile-inventory") throw new Error("profile-control-upgrade-credential-read-refused");
  if (r.readyUpgrade !== undefined || r.scope === "profile-upgrade") throw new Error("profile-stopped-upgrade-credential-read-refused");
  if (r.scope === "profile-maintenance" || r.scope === "profile-settlement" || r.scope === "profile-restore" || r.scope === "profile-pending-logout-inventory") throw new Error("profile-settlement-credential-read-refused");
  if (r.scope === "profile" || r.scope === "profile-initialization") assertCurrentProfileAccess(self);
}

export /** The checkpoint-only connection: only the read lane its host designated may open the store read-write, and only to checkpoint. */
function assertCheckpointOnlyDatabase(self: RuntimeAdmission, path: string): void {
  const r = recordOf(self);
  if (r.scope !== "read-lane") throw new Error("read-lane-checkpoint-admission-required");
  if (!r.readLaneCheckpoint) throw new ReadLaneWriteRefusedError("checkpoint-only");
  assertReadLanePath(self, path);
}

export /** Only a read lane opens the dashboard read-worker mode, and a read lane opens nothing else. */
function assertAuthorityOpenMode(self: RuntimeAdmission, openMode: string): void {
  const r = recordOf(self);
  self.assertLive();
  const lane = openMode === "dashboard-read-worker-read-only-no-migrate";
  if (r.scope === "read-lane" && !lane) throw new ReadLaneWriteRefusedError(`open:${openMode}`);
  if (r.scope !== "read-lane" && lane) throw new Error("read-lane-open-mode-refused");
}

export function isProfileInitialization(self: RuntimeAdmission): boolean {
  const r = recordOf(self);
  self.assertLive();
  return r.scope === "profile-initialization" || r.scope === "profile-upgrade";
}

export function assertProfileInitialization(self: RuntimeAdmission): void {
  const r = recordOf(self);
  self.assertReadable();
  if (r.scope !== "profile-initialization" && r.scope !== "profile-upgrade") throw new Error("profile-initialization-authority-required");
}

export function isFlatBackup(self: RuntimeAdmission): boolean { const r = recordOf(self); self.assertLive(); return r.scope === "flat-backup"; }

export function isInstallation(self: RuntimeAdmission): boolean { const r = recordOf(self); self.assertLive(); return r.scope === "installation"; }

export function assertReadLanePath(self: RuntimeAdmission, path: string): void {
  const r = recordOf(self);
  self.assertLive();
  if (!r.authorityDatabasePaths.has(resolve(path))) throw new Error("read-lane-path-refused");
}
