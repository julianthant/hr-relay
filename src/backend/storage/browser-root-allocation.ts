import { fileStatus } from "./file-identity.js";
import { BrowserRootSchema, type BrowserRootOwner, type BrowserRoot } from "./browser-root-contract.js";
import { randomUUID } from "node:crypto";
import type { BrowserRootLaunchEvent } from "../../rules/sessions/browser-root-transition.js";
import { createBrowserSourceRecovery, retainAuthoritySourceClosure } from "./source-closure.js";
import { bindBrowserRootLaunch, BrowserRootUnavailableError } from "./browser-root-launch.js";
import { advanceLaunch, assertRow, digest, increment, replaceRow, same } from "./browser-root-rows.js";
import { onboardingProfileDirectory, runNativeBrowserProbe, profileReservations, assertPrivateProfilePath } from "./browser-profile-paths.js";
import type { BrowserRootLaunchInput, SignupBrowserRootInput, RegistryOwners } from "./browser-root-owners.js";

function assertPriorLaunch(prior: BrowserRoot | undefined, input: BrowserRootLaunchInput, owner: BrowserRootOwner, profileRoot: string) {
  if (prior === undefined) {
    if (fileStatus(input.profileDirectory, true) !== undefined) throw new BrowserRootUnavailableError();
    return;
  }
  assertReusableLaunch(prior, input, owner, profileRoot);
}

function assertReusableLaunch(prior: BrowserRoot, input: BrowserRootLaunchInput, owner: BrowserRootOwner, profileRoot: string) {
  const commandRotation = prior.owner.kind === 'command' && owner.kind === 'command' && prior.profileId === input.profileId && prior.profileRoot === profileRoot;
  if (prior.native !== undefined || prior.launch.state !== "closed" || prior.profileId !== input.profileId
    || !commandRotation && !same(prior.owner, owner) || prior.profileRoot !== profileRoot) throw new BrowserRootUnavailableError();
  if (prior.credentialFingerprint !== null && prior.credentialFingerprint !== input.credentialFingerprint
      && !(commandRotation && fileStatus(input.profileDirectory, true) === undefined)) throw new BrowserRootUnavailableError();
}

function reserveLaunch({ mutate, admission, current, relativeDirectory, ownerOf }: RegistryOwners, request: BrowserRootLaunchInput | SignupBrowserRootInput) {
  let selected: Readonly<{ input: BrowserRootLaunchInput; owner: BrowserRootOwner }> | undefined;
  const assertCurrent = () => { if (selected === undefined || !same(current(selected.input), selected.owner)) throw new BrowserRootUnavailableError(); };
  const allocated = mutate(document => {
    if (document.schemaVersion !== 3) throw new BrowserRootUnavailableError();
    let input: BrowserRootLaunchInput;
    if ("profileDirectory" in request) input = request;
    else {
      const owner = ownerOf(request.owner, request.profileId, request.profileRoot), profileRoot = relativeDirectory(request.profileRoot);
      const prior = document.roots.find(row => row.profileId === request.profileId && row.profileRoot === profileRoot && same(row.owner, owner));
      input = { ...request, profileDirectory: onboardingProfileDirectory(request.profileRoot, prior?.handle ?? document.nextHandle) };
    }
    const owner = current(input), profileRoot = relativeDirectory(input.profileRoot), root = relativeDirectory(input.profileDirectory);
    selected = { input, owner };
    assertCurrent();
    const prior = document.roots.find(row => row.directory === root);
    assertPriorLaunch(prior, input, owner, profileRoot);
    const row = BrowserRootSchema.parse({ handle: prior?.handle ?? document.nextHandle, profileId: input.profileId, profileRoot, directory: root, owner,
      sessionGeneration: admission.browserRegistry.captureBrowserRegistryContext().sessionGeneration, credentialFingerprint: input.credentialFingerprint,
      launch: { launchId: randomUUID(), generation: document.nextGeneration, state: "launching" } });
    return { document: { ...document, nextHandle: prior === undefined ? increment(document.nextHandle) : document.nextHandle,
      nextGeneration: increment(document.nextGeneration), roots: prior === undefined
      ? [...document.roots, row] : document.roots.map(entry => entry === prior ? row : entry) }, result: { row, input } };
  }, assertCurrent);
  return { allocated, assertCurrent };
}

export function allocateLaunch(context: RegistryOwners, request: BrowserRootLaunchInput | SignupBrowserRootInput) {
  const { signupRecoveries, mutate, read, assertHeld, admission, lifetime, path } = context;
  const { allocated, assertCurrent } = reserveLaunch(context, request);
  let captured = allocated.row;
  const recovery = createBrowserSourceRecovery();
  if (captured.owner.kind === "signup") signupRecoveries.set(captured.launch.launchId, recovery);
  function transition(event: BrowserRootLaunchEvent, guard: () => void): void {
    guard();
    captured = mutate(document => {
      assertRow(document, captured);
      if (captured.native !== undefined || event.type === "recover" && event.launchDigest !== digest(captured.launch)) throw new BrowserRootUnavailableError();
      const row = BrowserRootSchema.parse({ ...captured, launch: advanceLaunch(captured.launch, event) });
      return { document: replaceRow(document, captured, row), result: row };
    }, guard);
  }
  return bindBrowserRootLaunch(allocated, {
    recovery, assertHeld, assertCurrent, transition,
    heldRow: () => read().roots.find(row => row.directory === captured.directory),
    assertRow: () => { assertRow(read(), captured); },
    digest: () => digest(captured.launch),
    assertReserved: () => {
      if (!profileReservations.has(allocated.input.profileDirectory)) throw new BrowserRootUnavailableError();
      assertPrivateProfilePath(allocated.input.profileRoot, allocated.input.profileDirectory);
    },
    runProbe: probe => runNativeBrowserProbe(allocated.input.profileRoot, allocated.input.profileDirectory, probe),
    retain(errors) {
      const failure = retainAuthoritySourceClosure(errors, { admission, directory: { path, captured, lifetime } });
      admission.retainSourceClosure(failure); lifetime.retainSourceClosure(failure);
      return failure;
    },
  });
}
