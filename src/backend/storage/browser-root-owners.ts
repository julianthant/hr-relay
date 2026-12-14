import { BrowserRootOwnerSchema, type BrowserRootOwner } from "./browser-root-contract.js";
import type { ChildProcess } from "node:child_process";
import { AbsolutePathSchema } from "../../models/config/schema.js";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { RuntimeAdmission } from "./admission/admission.js";
import { requireRuntimeAdmission } from "./admission/admission-identity.js";
import { RuntimeLifetimeLock } from "./admission/lifetime-lock.js";
import { AuthorityDatabase } from "./sqlite/authority-database.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";
import { same } from "./browser-root-rows.js";
import type { BrowserProfileProbeOptions } from "./browser-profile-paths.js";
import type { RegistryStorage } from "./browser-root-registry.js";

const [WorkerOwner, SignupOwner, CommandOwner, WorkflowHostOwner] = BrowserRootOwnerSchema.options;
export type BrowserLaunchOwner = Readonly<{ kind: "worker"; database: AuthorityDatabase; workerId: string; stoppedProcess?: ChildProcess }>
  | Readonly<z.infer<typeof SignupOwner> | z.infer<typeof WorkflowHostOwner> | { kind: 'command'; capability: CommandBrowserCapability }>;
declare const commandBrowserBrand: unique symbol;
export interface CommandBrowserCapability { readonly [commandBrowserBrand]: true }
const commandCapabilities = new WeakMap<CommandBrowserCapability, Readonly<{ admission: RuntimeAdmission;
  binding: ReturnType<RuntimeAdmission['browserRegistry']['captureBrowserRegistryContext']>; owner: z.infer<typeof CommandOwner>; profileRoot: string; profileDirectory: string }>>();
export function commandProfileDirectory(profileRoot: string): string { return resolve(AbsolutePathSchema.parse(profileRoot), 'commands', 'sharepoint'); }
export function admitCommandBrowser(input: RuntimeAdmission, value: Readonly<{ commandId: string; requestDigest: string; profileRoot: string }>): CommandBrowserCapability {
  const admission = requireRuntimeAdmission(input), binding = admission.browserRegistry.captureBrowserRegistryContext();
  if (binding.profileId === null) throw new BrowserRootUnavailableError();
  admission.browserRegistry.assertBrowserRegistryLaunch(binding.profileId);
  const owner = CommandOwner.parse({ kind: 'command', commandId: value.commandId, requestDigest: value.requestDigest, system: 'sharepoint' });
  const profileRoot = resolve(AbsolutePathSchema.parse(value.profileRoot)), profileDirectory = commandProfileDirectory(profileRoot);
  const withinProfile = relative(join(binding.machineRoot, 'profiles', binding.profileId), profileRoot);
  if (!withinProfile || isAbsolute(withinProfile) || withinProfile.split(sep).includes('..')) throw new BrowserRootUnavailableError();
  const capability = Object.freeze({}) as CommandBrowserCapability;
  commandCapabilities.set(capability, { admission, binding, owner, profileRoot, profileDirectory });
  return capability;
}
function commandOwner(admission: RuntimeAdmission, capability: CommandBrowserCapability, { profileId, directory, cleanup }: { profileId: string; directory: string; cleanup: boolean }) {
  const source = commandCapabilities.get(capability);
  if (source === undefined || source.admission !== admission || source.binding.profileId !== profileId || source.profileDirectory !== directory) throw new BrowserRootUnavailableError();
  admission.browserRegistry.assertBrowserRegistryCustody();
  if (!cleanup) {
    admission.browserRegistry.assertBrowserRegistryLaunch(profileId);
    if (!same(admission.browserRegistry.captureBrowserRegistryContext(), source.binding)) throw new BrowserRootUnavailableError();
  }
  return source.owner;
}
export interface BrowserRootLaunchInput {
  readonly profileId: string;
  readonly profileRoot: string;
  readonly profileDirectory: string;
  readonly owner: BrowserLaunchOwner;
  readonly credentialFingerprint: string | null;
}
export type SignupBrowserRootInput = Readonly<Omit<BrowserRootLaunchInput, "profileDirectory" | "owner"> & { owner: z.infer<typeof SignupOwner> }>;
export interface BrowserRootLaunch {
  readonly launchId: string;
  readonly generation: number;
  opened(): void;
  closing(): void;
  closed(): void;
  uncertain(error: unknown): never;
  recover(probe: BrowserProfileProbeOptions, assertCurrent: () => void, proof: () => Promise<void>): Promise<void>;
}
export function registryOwners(storage: RegistryStorage) {
  const { admission, binding, lifetime, relativeDirectory, read } = storage;
  function ownerOf(owner: BrowserLaunchOwner, profileId: string, profileDirectory: string, cleanup = false): BrowserRootOwner {
    if (owner.kind === "worker" || owner.kind === "workflow-host") {
      admission.browserRegistry.assertBrowserRegistryLaunch(profileId);
      if (owner.kind === "workflow-host") {
        if (!(lifetime instanceof RuntimeLifetimeLock)) throw new BrowserRootUnavailableError();
        return WorkflowHostOwner.parse(owner);
      }
      if (owner.stoppedProcess !== undefined && !cleanup) throw new BrowserRootUnavailableError();
      return WorkerOwner.parse(AuthorityDatabase.prototype.browserWorkerOwner.call(owner.database, admission, owner.workerId, owner.stoppedProcess));
    }
    if (owner.kind === 'command') return commandOwner(admission, owner.capability, { profileId, directory: profileDirectory, cleanup });
    const parsed = SignupOwner.parse(owner);
    if (cleanup) admission.browserRegistry.assertBrowserRegistryCleanup(profileId, parsed);
    else admission.browserRegistry.assertBrowserRegistryLaunch(profileId, parsed);
    return parsed;
  }
  function current(input: BrowserRootLaunchInput, cleanup = false): BrowserRootOwner {
    if (input.owner.kind === 'command' && commandCapabilities.get(input.owner.capability)?.profileRoot !== input.profileRoot) throw new BrowserRootUnavailableError();
    const owner = ownerOf(input.owner, input.profileId, input.profileDirectory, cleanup), captured = admission.browserRegistry.captureBrowserRegistryContext();
    const expected = owner.kind === "signup" ? { ...binding, sessionGeneration: captured.sessionGeneration } : binding;
    if (!(cleanup && (owner.kind === "signup" || owner.kind === "command")) && !same(captured, expected)) throw new BrowserRootUnavailableError();
    return owner;
  }
  function signupRoot(input: SignupBrowserRootInput, cleanup = false): BrowserRootLaunchInput | undefined {
    const owner = ownerOf(input.owner, input.profileId, input.profileRoot, cleanup), profileRoot = relativeDirectory(input.profileRoot);
    const row = read().roots.find(row => row.profileId === input.profileId && row.profileRoot === profileRoot && same(row.owner, owner));
    if (row === undefined) return undefined;
    const result = { ...input, profileDirectory: join(binding.machineRoot, ...row.directory.split("/")) };
    current(result, cleanup);
    return result;
  }
  return { ...storage, current, ownerOf, signupRoot };
}

export type RegistryOwners = ReturnType<typeof registryOwners>;
