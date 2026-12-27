import { lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { hash } from "./existing-data-backup-files.js";
import { fixedLayoutEntries, type FixedLayoutEntry, type FixedLayoutIntent } from "./fixed-layout-plan.js";

type Window = { profileId?: string; locked?: boolean; writing?: boolean };

function visible(entries: readonly FixedLayoutEntry[], window: Window, stage?: string) {
  const database = "data/profiles/" + window.profileId + "/state.db";
  const lock = "control/stopped-store-" + window.profileId + ".lock";
  return entries.filter(row => row.path !== stage && !(window.locked && row.path === lock)
    && !(window.writing && [database, database + "-wal", database + "-shm"].includes(row.path)));
}

function requireSame(before: unknown, after: unknown) {
  if (canonicalJsonStringify(before) !== canonicalJsonStringify(after)) throw new Error("fixed-layout-entry-changed");
}

export function retainLayoutFiles(machine: RuntimeAdmission, intent: FixedLayoutIntent, members = intent.profiles.map(plan => plan.profileId)) {
  const root = join(intent.targetWorkspace, ".tracker"), source = join(intent.sourceWorkspace, ".tracker", "data");
  const operation = machine.machine.maintenanceOperation();
  const fence = fixedLayoutEntries(source);
  let expected = fixedLayoutEntries(root);
  const custody = () => {
    machine.checks.assertExclusive();
    machine.machine.assertOfflineMaintenance(operation);
    assertMaintenanceCustodyAvailable("layout-migration");
    if (machine.stateRoot !== join(root, "data") || machine.locator.installationId !== intent.installationId) throw new Error("fixed-layout-claim-changed");
    requireSame([...members].sort(), [...machine.machine.readStartupProfileIds()].sort());
    if (lstatSync(join(intent.sourceWorkspace, ".tracker", "control"), { throwIfNoEntry: false })) throw new Error("fixed-layout-control-duplicated");
    requireSame(fence, fixedLayoutEntries(source));
    operation.assertHeld();
  };
  const check = (window: Window = {}, stage?: string) => {
    custody();
    const actual = fixedLayoutEntries(root);
    requireSame(visible(expected, window, stage), visible(actual, window, stage));
    if (window.writing) assertDatabaseIdentity(expected, actual, window.profileId);
    operation.assertHeld();
    return actual;
  };
  const replace = (window: Window, stage: string, destination: string, bytes: Buffer) => {
    const from = relative(root, stage).split(sep).join("/"), to = relative(root, destination).split(sep).join("/");
    const actual = check(window, from);
    const staged = actual.find(row => row.path === from), prior = expected.find(row => row.path === from);
    if (prior) requireSame(prior, staged);
    if (staged?.kind !== "file" || staged.digest !== hash(bytes) || (staged.mode & 0o7777) !== 0o600) throw new Error("fixed-layout-stage-changed");
    expected = expected.filter(row => row.path !== from).map(row => row.path === to ? { ...staged, path: to } : row);
  };
  function guard(profileId: string, held: { assertHeld(): void }, validate?: () => void) {
    const window = { profileId, locked: true, writing: validate !== undefined };
    return {
      check() {
        check(window);
        validate?.();
        held.assertHeld();
      },
      replace(stage: string, path: string, bytes: Buffer) {
        replace(window, stage, path, bytes);
        validate?.();
        held.assertHeld();
      },
    };
  }
  return { check, guard, replace, closed(profileId: string) {
    expected = check({ profileId, writing: true });
  } };
}

function assertDatabaseIdentity(before: readonly FixedLayoutEntry[], after: readonly FixedLayoutEntry[], profileId?: string) {
  const path = "data/profiles/" + profileId + "/state.db";
  const prior = before.find(row => row.path === path), current = after.find(row => row.path === path);
  if (prior?.kind !== "file" || current?.kind !== "file" || prior.device !== current.device || prior.inode !== current.inode
    || prior.mode !== current.mode) throw new Error("fixed-layout-person-file-changed");
}

export type LayoutFiles = ReturnType<typeof retainLayoutFiles>;
