import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { noSymlinkAncestry, readPrivateFile, type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { assertCanonicalProfileBinding } from "../sqlite/profile-local-databases.js";
import { FixedLayoutActivationSchema, FixedLayoutIntentSchema, fixedLayoutTransition, type FixedLayoutActivation, type FixedLayoutIntent } from "./fixed-layout-plan.js";
import type { LayoutFiles } from "./layout-files.js";
import { bindLayoutDatabase } from "./fixed-layout-witness.js";
import { proveProfileRootsUnused } from "./process-closure.js";

export function assertDistinctActivations(intent: FixedLayoutIntent) {
  const snapshots = new Set<string>(), commands = new Set<string>(), audits = new Set<string>();
  for (const plan of intent.profiles) {
    const id = plan.snapshot.configSnapshotId;
    if (snapshots.has(id)) throw new Error("fixed-layout-snapshot-collision");
    snapshots.add(id);
    const command = plan.settingsUpdate ?? plan.settingsInitialization;
    if (!command) continue;
    if (commands.has(command.commandId) || audits.has(command.auditId)) throw new Error("fixed-layout-command-collision");
    commands.add(command.commandId);
    audits.add(command.auditId);
  }
}

function validateStage(intent: FixedLayoutIntent | undefined, staged: FixedLayoutIntent | undefined, stageName: string | undefined, published: boolean) {
  if (intent === undefined || staged !== undefined && (stageName !== `.fixed-layout-${staged.operationId}-${staged.phase}.stage`
    || canonicalJsonStringify({ ...staged, phase: intent.phase }) !== canonicalJsonStringify(intent)
    || fixedLayoutTransition(!published ? "absent" : intent.phase, staged.phase) !== "advance")) throw new Error("fixed-layout-journal-stage-changed");
  return intent;
}

export function readFixedLayoutIntent(workspace: string): FixedLayoutIntent | undefined {
  const path = join(workspace, ".tracker", "fixed-layout.json"), ancestry = new Map<string, DirectoryIdentity>();
  if (!noSymlinkAncestry(dirname(path), ancestry)) return undefined;
  const document = readPrivateFile(path, { label: "lock", maxBytes: 16 * 1024 * 1024 });
  if (!noSymlinkAncestry(dirname(path), ancestry)) throw new Error("fixed-layout-journal-ancestry-changed");
  const parse = (bytes: Uint8Array) => FixedLayoutIntentSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  const stages = readdirSync(dirname(path)).filter(name => name.startsWith(".fixed-layout-"));
  if (stages.length > 1) throw new Error("fixed-layout-journal-stages-unknown");
  const stageName = stages[0], stage = stageName === undefined ? undefined : readPrivateFile(join(dirname(path), stageName), { label: "lock", maxBytes: 16 * 1024 * 1024 });
  if (document === undefined && stage === undefined) return undefined;
  const staged = stage === undefined ? undefined : parse(stage.bytes);
  const intent = validateStage(document === undefined ? staged : parse(document.bytes), staged, stageName, document !== undefined);
  assertDistinctActivations(intent);
  if (stage && !stage.bytes.equals(Buffer.from(JSON.stringify({ ...intent, phase: staged?.phase }) + "\n"))) throw new Error("fixed-layout-journal-stage-changed");
  if (intent.targetWorkspace !== workspace || intent.targetWorkspace === intent.sourceWorkspace) throw new Error("fixed-layout-workspace-mismatch");
  if (!noSymlinkAncestry(dirname(path), ancestry)) throw new Error("fixed-layout-journal-ancestry-changed");
  return deepFreeze(intent);
}

const FixedLayoutProfileClaimSchema = z.strictObject({ operationId: z.uuid(), profileId: z.uuid() });
export type FixedLayoutProfileClaim = z.infer<typeof FixedLayoutProfileClaimSchema>;
type FixedLayoutProfileSource = Readonly<{ machine: RuntimeAdmission; operation: OfflineMaintenanceOperation;
  stateRoot: string; artifactRoot: string; binding: Readonly<{ installationId: string; profileId: string }>;
  activation: FixedLayoutActivation; files: LayoutFiles; assertHeld(): void }>;
const layoutProfiles = new WeakMap<FixedLayoutProfileClaim, FixedLayoutProfileSource>();

export function requireFixedLayoutProfileClaim(claim: FixedLayoutProfileClaim, machine?: RuntimeAdmission): FixedLayoutProfileSource {
  const source = layoutProfiles.get(claim);
  if (source === undefined || machine !== undefined && source.machine !== machine) throw new Error("fixed-layout-claim-unissued");
  source.assertHeld();
  return source;
}

export function issueFixedLayoutProfile(machine: RuntimeAdmission, operation: OfflineMaintenanceOperation,
  activation: FixedLayoutActivation, files: LayoutFiles): FixedLayoutProfileClaim {
  machine.checks.assertExclusive();
  machine.machine.assertOfflineMaintenance(operation);
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("fixed-layout-installation-required");
  const registry = machine.readProfileRegistry();
  if (!machine.machine.readStartupProfileIds().includes(activation.profileId)) throw new Error("fixed-layout-registered-person-required");
  const stateRoot = join(machine.stateRoot, "profiles", activation.profileId), artifactRoot = join(stateRoot, "artifacts");
  const binding = { installationId: machine.locator.installationId, profileId: activation.profileId };
  const plan = deepFreeze(FixedLayoutActivationSchema.parse(activation));
  if (plan.authorityPath !== join(stateRoot, "state.db") || plan.snapshot.config.paths.stateRoot !== stateRoot
      || plan.snapshot.config.paths.artifactRoot !== artifactRoot || plan.snapshot.config.paths.browserProfileRoot !== join(stateRoot, "browsers")) throw new Error("fixed-layout-config-path-mismatch");
  const journal = readFixedLayoutIntent(context.workspace);
  if (journal?.phase !== "configuring") throw new Error("fixed-layout-publication-required");
  const journalIdentity = canonicalJsonStringify(journal);
  files.check();
  assertCanonicalProfileBinding(plan.authorityPath, binding);
  const assertDatabase = bindLayoutDatabase(plan.authorityPath);
  const ancestry = new Map<string, DirectoryIdentity>();
  const assertHeld = () => {
    machine.checks.assertExclusive();
    machine.machine.assertOfflineMaintenance(operation);
    const current = readFixedLayoutIntent(context.workspace);
    if (current?.phase !== "configuring" || canonicalJsonStringify(current) !== journalIdentity || current.installationId !== binding.installationId
      || canonicalJsonStringify(current.profiles.find(profile => profile.profileId === binding.profileId)) !== canonicalJsonStringify(plan)
      || canonicalJsonStringify(machine.readProfileRegistry()) !== canonicalJsonStringify(registry)
      || !noSymlinkAncestry(stateRoot, ancestry) || !noSymlinkAncestry(artifactRoot, ancestry)) throw new Error("fixed-layout-claim-changed");
    assertDatabase();
  };
  assertHeld();
  proveProfileRootsUnused([stateRoot]);
  assertHeld();
  const claim = Object.freeze(FixedLayoutProfileClaimSchema.parse({ operationId: operation.operationId, profileId: binding.profileId }));
  layoutProfiles.set(claim, Object.freeze({ machine, operation, stateRoot, artifactRoot, binding: Object.freeze(binding), activation: plan, files, assertHeld }));
  return claim;
}
