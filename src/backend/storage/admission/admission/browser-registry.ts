import { join } from "node:path";
import { z } from "zod";
import { ProfileOperationSchema, type DuoReenrolOperation, type SignUpOperation } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { assertSourceClosuresProved } from "../../source-closure.js";
import type { RuntimeAdmission } from "../admission.js";
import { requireRuntimeAdmission } from "../admission-identity.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { recordOf, type AdmissionScope } from "./admission-record.js";
import { readLaneFacet } from "./liveness-scope.js";
import { assertMachineRuntime } from "./machine-lease.js";

type BrowserSignup = Readonly<{ operationId: string; accountId: string; providerGeneration: number }>;
type BrowserRegistryContext = Readonly<{ machineRoot: string; installationId: string; sessionGeneration: number; profileId: string | null }>;

const UNREGISTERED_SCOPES: ReadonlySet<AdmissionScope> = new Set(["profile-layout", "stopped-control-inventory", "flat-backup",
  "synthetic", "synthetic-verified-copy", "synthetic-stopped-staged"]);
const REGISTERED_SCOPES: ReadonlySet<AdmissionScope> = new Set(["profile-ready-upgrade", "installation", "profile", "profile-maintenance",
  "profile-restore", "profile-initialization", "profile-upgrade", "profile-settlement", "profile-pending-logout-inventory",
  "stopped-incomplete-profile-inventory"]);

export interface AdmissionBrowserRegistry {
  assertBrowserRegistryCustody(): void;
  hasCurrentBrowserRegistry(): boolean;
  captureBrowserRegistryContext(): BrowserRegistryContext;
  assertBrowserRegistryLaunch(profileId: string, signup?: BrowserSignup): void;
  assertBrowserRegistryCleanup(profileId: string, signup: BrowserSignup): string;
  assertAutomaticRestoreBrowserRegistry(): void;
  assertBrowserRegistryMaintenance(): OfflineMaintenanceOperation;
}

export function createBrowserRegistry(self: RuntimeAdmission): AdmissionBrowserRegistry {
  const registry: AdmissionBrowserRegistry = {
    assertBrowserRegistryCustody: () => { assertBrowserRegistryCustody(self); },
    hasCurrentBrowserRegistry: () => hasCurrentBrowserRegistry(self),
    captureBrowserRegistryContext: () => captureBrowserRegistryContext(self),
    assertBrowserRegistryLaunch: (profileId, signup) => { assertBrowserRegistryLaunch(self, profileId, signup); },
    assertBrowserRegistryCleanup: (profileId, signup) => canonicalJsonStringify(browserRegistrySignup(self, profileId, signup)),
    assertAutomaticRestoreBrowserRegistry: () => { assertAutomaticRestoreBrowserRegistry(self); },
    assertBrowserRegistryMaintenance: () => {
      const operation = self.machine.maintenanceOperation();
      self.machine.assertOfflineMaintenance(operation);
      return operation;
    },
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(registry) : registry);
}

function assertBrowserRegistryCustody(self: RuntimeAdmission): void {
  self.assertLive(); const r = recordOf(self); assertSourceClosuresProved(r.sourceFailures);
  if (r.scope === "profile-layout") throw new Error("fixed-layout-browser-mutation-refused");
  r.profileParent?.browserRegistry.assertBrowserRegistryCustody();
  self.lifetime.assertSourceCustody();
}

function hasCurrentBrowserRegistry(self: RuntimeAdmission): boolean {
  requireRuntimeAdmission(self); self.assertReadable(); const r = recordOf(self); assertSourceClosuresProved(r.sourceFailures);
  if (UNREGISTERED_SCOPES.has(r.scope)) { self.checks.assertStorageRootsSafe(); return false; }
  if (!REGISTERED_SCOPES.has(r.scope)) throw new Error("browser-registry-purpose-unavailable");
  assertBrowserRegistryCustody(self); captureBrowserRegistryContext(self); return true;
}

function captureBrowserRegistryContext(self: RuntimeAdmission): BrowserRegistryContext {
  self.assertLive();
  const r = recordOf(self);
  let machine: RuntimeAdmission = r.profileParent ?? self;
  for (let parent = recordOf(machine).profileParent; parent !== undefined; parent = recordOf(machine).profileParent) machine = parent;
  if (recordOf(machine).scope !== "installation") throw new Error("browser-registry-installation-required");
  if (r.predecessorRestore !== undefined && r.automaticRestore === undefined) r.predecessorRestore.assertCurrent();
  const generation = r.automaticRestore?.profile.continuity.generation ?? r.predecessorRestore?.generation ?? machine.readProfileRegistry().sessionGeneration;
  return Object.freeze({ machineRoot: recordOf(machine).stateRoot, installationId: machine.locator.installationId,
    sessionGeneration: generation,
    profileId: r.profileBinding?.profileId ?? null });
}

function assertBrowserRegistryLaunch(self: RuntimeAdmission, profileId: string, signup?: BrowserSignup): void {
  if (signup === undefined) {
    self.assertProfileRuntime();
    if (self.profileBinding.profileId !== profileId) throw new Error("browser-registry-profile-mismatch");
    return;
  }
  const operation = browserRegistrySignup(self, profileId, signup);
  if (operation.kind === "sign-up" ? operation.phase !== "applying" || operation.onboarding?.abort !== undefined
    : operation.commit !== undefined || operation.abort !== undefined) throw new Error("browser-registry-signup-unavailable");
}

function browserRegistrySignup(self: RuntimeAdmission, profileId: string, signup: BrowserSignup): SignUpOperation | DuoReenrolOperation {
  assertMachineRuntime(self);
  const file = readPrivateFile(join(recordOf(self).stateRoot, "machine", "operations", `${z.uuid().parse(signup.operationId)}.json`), { label: "lock", maxBytes: 1_048_576 });
  if (file === undefined) throw new Error("browser-registry-signup-unavailable");
  const operation = ProfileOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
  if (operation.kind === "logout") throw new Error("browser-registry-signup-unavailable");
  const draft = operation.kind === "sign-up" ? operation.onboarding : operation.draft;
  if (operation.profileId !== profileId || operation.operationId !== signup.operationId
    || operation.kind === "sign-up" && !(operation.phase === "applying" || operation.phase === "publishing")
    || draft?.accountId !== signup.accountId || draft.generation !== signup.providerGeneration) throw new Error("browser-registry-signup-unavailable");
  return operation;
}

function assertAutomaticRestoreBrowserRegistry(self: RuntimeAdmission): void {
  self.assertLive();
  const r = recordOf(self);
  if ((r.scope !== "profile-restore" && r.scope !== "profile-maintenance")
    || (r.automaticRestore === undefined && r.predecessorRestore === undefined)) throw new Error("profile-restore-browser-custody-required");
  const operation = self.machine.maintenanceOperation();
  self.machine.assertOfflineMaintenance(operation);
  if (r.automaticRestore !== undefined) self.restore.assertAuthorityRestoreCurrent(r.automaticRestore, operation);
  else r.predecessorRestore?.assertCurrent();
}
