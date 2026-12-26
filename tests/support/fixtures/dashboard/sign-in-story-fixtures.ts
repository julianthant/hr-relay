
import type { ProfileOnboardingBrowser, ProfileOnboardingMethodState, ProfileOnboardingState } from "../../../../src/models/profiles/public-profile.js";
import { type ServedOnboardingPort } from "../../../../src/dashboard/surfaces/shell/onboarding-model.js";

type MethodKind = ProfileOnboardingMethodState["state"];
const OPERATION = "00000000-0000-4000-8000-000000000001";
const PROFILE = "00000000-0000-4000-8000-000000000002";
const ATTEMPT = "00000000-0000-4000-8000-000000000003";

const method = (state: MethodKind): ProfileOnboardingMethodState => ({
  state, ...(state === "pending" || state === "unknown" ? { attemptId: ATTEMPT } : {}),
  ceremonyObserved: state === "complete", portalAccepted: state === "complete", operatorConfirmed: state === "complete", exactCredentialRequestObserved: state === "complete",
});

export function duoDraft(key: MethodKind, browser: ProfileOnboardingBrowser = { state: "open", generation: 1 }): ProfileOnboardingState {
  return { state: "onboarding", operationId: OPERATION, profileId: PROFILE,
    step: key === "complete" ? "ready" : "duo", methods: { key: method(key) }, browser };
}

export interface SignInScene {
  readonly step?: "duo" | "ready";
  readonly setup?: "fast" | "duo";
  readonly draft?: ProfileOnboardingState;

  readonly reenrol?: boolean;
  readonly cancelOnly?: boolean;
  readonly reenrolSwitch?: ServedOnboardingPort["reenrolSwitch"];


  readonly profileProblem?: string;

  readonly noReply?: boolean;
  readonly unavailable?: boolean;
  readonly press?: readonly string[];

  readonly wait?: number;
  readonly confirm?: boolean;
  readonly duoPage?: boolean;
}

const never = <T,>() => new Promise<T>(() => undefined);
const lost = async (): Promise<never> => { throw new Error("lost response"); };

export function sceneStubPort(scene: SignInScene): ServedOnboardingPort {
  return Object.freeze<ServedOnboardingPort>({
    onboarding: scene.draft, reenrolSwitch: scene.reenrolSwitch,
    ...(scene.cancelOnly === true ? { cancelOnly: true } : {}),
    ...(scene.reenrol === true ? { reenrol: true } : {}), ...(scene.unavailable === true ? { unavailable: true } : {}),
    complete: scene.noReply === true ? lost : never, cancel: scene.noReply === true ? lost : never, cancelDuo: never, showBrowser: scene.noReply ? lost : never, reopenBrowser: never,
    openPortal: never, start: scene.noReply ? lost : never, confirmDuo: never,
  });
}
