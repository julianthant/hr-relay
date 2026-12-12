import type { SessionContext } from "./session-context.js";
import type { StartupRegistrationProof } from "../storage/admission/admission.js";
import { readOperations } from "./session-authority.js";
import { type SignUpOperation, type DuoReenrolOperation, assertFinishedProfileOnboarding } from "../../models/profiles/profile.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { assertPublishedFinish, settleSignUp, issueOnboardingSession, registeredReenrol } from "./session-drafts.js";
import { withProfileLock } from "./registry.js";
import { admitSignedIn } from "./session-login.js";
import { cancelOnboarding } from "./session-sign-up.js";
import { abortDuoReenrol, discardDuoReenrol } from "./session-duo-commit.js";
import { join, basename } from "node:path";
import { createBrowserRoots, assertPrivateProfilePath } from "../storage/browser-roots.js";
import { lstatSync, readdirSync } from "node:fs";
import { NativeBrowserClosureUnprovedError, createNativeBrowserProbe } from "../runtime/browser/native-browser.js";
import { systemClock } from "../../rules/time/clock.js";
import { resolveConfigWithProvenance } from "../app/config/resolve.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { createTimeoutDeadlineScheduler } from "../runtime/scheduling/timeout-deadline-scheduler.js";

export async function recoverOnboarding(ctx: SessionContext, options: Readonly<{ deferActivation?: boolean; finishOnly?: boolean; registrationProofs?: readonly StartupRegistrationProof[] }> = {}): Promise<void> {
  const operations = readOperations(ctx).filter((entry): entry is SignUpOperation => entry.kind === "sign-up" && entry.onboarding !== undefined);
  const reenrolments = readOperations(ctx).filter((entry): entry is DuoReenrolOperation => entry.kind === "duo-reenrol");
  const selected = options.finishOnly === true ? operations.filter(operation => operation.onboarding?.finish !== undefined) : operations;
  const closed = options.finishOnly === true ? [] : reenrolments.filter(operation => operation.commit === undefined);
  if (selected.length === 0 && closed.length === 0) return;
  await closeAbandonedBrowsers(ctx, operations, reenrolments, [...selected, ...closed]);
  for (const operation of selected) {
    if (operation.onboarding?.finish !== undefined) {
      recoverFinishedSignUp(ctx, operation, options);
    } else {
      if (operation.onboarding?.abort === undefined) ctx.onboarding.recoverClosed(operation.operationId);
      const draft = readOperations(ctx).find((entry): entry is SignUpOperation => entry.kind === "sign-up" && entry.operationId === operation.operationId);
      if (draft === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
      if (draft.onboarding?.abort !== undefined && ctx.admission.machine.abortUnpublishedProfile(draft)) continue;
      const session = issueOnboardingSession(ctx, draft);
      await cancelOnboarding(ctx, session.token, operation.operationId);
    }
  }
  recoverReenrolments(ctx, closed);
}

async function closeAbandonedBrowsers(ctx: SessionContext, operations: readonly SignUpOperation[], reenrolments: readonly DuoReenrolOperation[], targets: readonly (SignUpOperation | DuoReenrolOperation)[]) {
  const selectedIds = new Set(targets.map(operation => operation.operationId));
  const browserRoot = join(ctx.machineRoot, "browsers", "onboarding");
  const browserRoots = createBrowserRoots(ctx.admission);
  const bound=[...operations, ...reenrolments].map(operation=>{
    const draft=operation.kind === "sign-up" ? operation.onboarding : operation.draft;
    if(draft===undefined)throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    const rootInput = browserRoots.signupRoot({ profileId: operation.profileId, profileRoot: browserRoot, credentialFingerprint: null,
      owner: { kind: "signup", operationId: operation.operationId, accountId: draft.accountId, providerGeneration: draft.generation } }, true);
    return {operation,rootInput};
  });
  assertPrivateProfilePath(ctx.machineRoot,browserRoot);
  const rootInfo=lstatSync(browserRoot,{throwIfNoEntry:false});
  if(rootInfo!==undefined&&(!rootInfo.isDirectory()||rootInfo.isSymbolicLink()
    ||readdirSync(browserRoot).some(name=>!bound.some(entry=>entry.rootInput !== undefined && basename(entry.rootInput.profileDirectory)===name)))) {
    throw new NativeBrowserClosureUnprovedError([new Error("abandoned-onboarding-browser-membership-unavailable")]);
  }
  const clock=ctx.input.clock??systemClock;
  const config=resolveConfigWithProvenance({},{primaryDisplay:null},clock,{stateRoot:ctx.machineRoot,artifactRoot:ctx.admission.artifactRoot}).config;
  const present=bound.filter(entry => selectedIds.has(entry.operation.operationId)).flatMap(entry=>{
    if(entry.rootInput !== undefined && lstatSync(entry.rootInput.profileDirectory,{throwIfNoEntry:false})!==undefined)return [{ ...entry, rootInput: entry.rootInput }];
    if (entry.operation.kind === "duo-reenrol") {
      if (entry.rootInput !== undefined && entry.operation.abort === undefined) throw new NativeBrowserClosureUnprovedError([new Error("abandoned-duo-reenrol-browser-missing-without-owned-cleanup")]);
      return [];
    }
    if(entry.operation.onboarding?.finish===undefined&&entry.operation.onboarding?.abort===undefined) {
      throw new NativeBrowserClosureUnprovedError([new Error("abandoned-onboarding-browser-missing-without-owned-cleanup")]);
    }
    return [];
  });
  const assertBound=()=>{
    ctx.admission.assertLive();
    for(const entry of bound){
      const current=readOperations(ctx).find(operation=>operation.operationId===entry.operation.operationId);
      if(current===undefined||canonicalJsonStringify(current)!==canonicalJsonStringify(entry.operation))throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    }
  };
  assertBound();
  for (const entry of present) {
    await browserRoots.withUnused(entry.rootInput.profileDirectory, createNativeBrowserProbe({ clock, scheduler: createTimeoutDeadlineScheduler(clock),
      closeProofMs: config.browser.closeProofMs, launchTimeoutMs: config.timeouts.sessionAcquireMs, signal: new AbortController().signal }),
    async ({ remove }) => { assertBound(); remove(); }, entry.rootInput);
    assertBound();
  }
  assertBound();
}

function recoverFinishedSignUp(ctx: SessionContext, operation: SignUpOperation, options: NonNullable<Parameters<typeof recoverOnboarding>[1]>): void {
  if (operation.phase !== "publishing") throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  const published = ctx.registry.read().profiles.find(row => row.profileId === operation.profileId);
  if (published !== undefined) assertPublishedFinish(ctx, operation, published.registration);
  else assertFinishedProfileOnboarding(operation);
  withProfileLock(ctx.machineRoot, () => {
    const profileId = settleSignUp(ctx, operation, options.registrationProofs?.find(proof => proof.operationId === operation.operationId));
    if (options.deferActivation !== true) admitSignedIn(ctx, profileId);
  });
}

function recoverReenrolments(ctx: SessionContext, closed: readonly DuoReenrolOperation[]): void {
  for (const operation of closed) {
    if (operation.draft.attempts.some(attempt => attempt.providerClosedAt === undefined)) ctx.onboarding.recoverClosed(operation.operationId);
    withProfileLock(ctx.machineRoot, () => {
      const aborted = abortDuoReenrol(ctx, registeredReenrol(ctx, operation.operationId));
      if (ctx.registry.read().activeProfileId === aborted.profileId) discardDuoReenrol(ctx, aborted);
    });
  }
}
