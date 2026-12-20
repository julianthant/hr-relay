import type { Page } from "@playwright/test";
import type { ProfileOnboardingBrowser, ProfileOnboardingMethodState, PublicProfileState } from "../../../../../../src/models/profiles/public-profile.js";
import { ErrorCodeSchema } from "../../../../../../src/rules/identity/ids.js";
import { BootFailureNotice } from "../../../../../../src/dashboard/app/dashboard-screen.js";
import { operatorFailureSentence } from "../../../../../../src/models/failures/error-catalog.js";
import { TooltipProvider } from "../../../../../../src/dashboard/ds/ui.js";
import { Onboarding } from "../../../../../../src/dashboard/surfaces/shell/onboarding.js";
import { OnboardingSetup } from "../../../../../../src/dashboard/surfaces/shell/onboarding-setup.js";
import { signInProblems, type OnboardingStep } from "../../../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { SIGN_IN_DETAILS, duoDraft, sceneStubPort, type SignInScene } from "../../../../fixtures/dashboard/sign-in-story-fixtures.js";
import { defineSurface, type Story } from "../story-catalogue.js";

type MethodState = ProfileOnboardingMethodState["state"];
type BrowserState = ProfileOnboardingBrowser["state"];
type SessionState = Exclude<PublicProfileState["state"], "active">;
const noop = () => undefined;
const OPERATION = "00000000-0000-4000-8000-000000000001";

function SignInPage({ scene }: { scene: SignInScene }) {
  const port = sceneStubPort(scene);
  const problems = signInProblems(scene.session, scene.authorityUnavailable === true);
  return <div data-app-root="" data-demo-theme="dark" className="flex h-screen min-h-[var(--ds-h-desktop-min)] min-w-[var(--ds-w-desktop-min)] flex-col overflow-hidden bg-[color:var(--ds-surface-page)] text-[color:var(--ds-fg)]">
    <TooltipProvider>{scene.setup !== undefined
      ? <OnboardingSetup page={scene.setup} port={port} />
      : <Onboarding step={scene.step ?? "setup"} onStep={noop} onDashboard={noop} port={port} authenticated={false}
        {...(problems.problem === undefined ? {} : { problem: problems.problem })} {...(problems.signInProblem === undefined ? {} : { signInProblem: problems.signInProblem })} />}</TooltipProvider>
  </div>;
}

async function fillDetails(page: Page, scene: SignInScene): Promise<void> {
  if (!scene.fill) return;
  for (const [label, value] of SIGN_IN_DETAILS) await page.getByLabel(label, { exact: true }).fill(value);
}

async function play(page: Page, scene: SignInScene): Promise<void> {
  await fillDetails(page, scene);
  let pressedInDialog = false;
  for (const name of scene.press ?? []) {
    if (await page.locator('[role="dialog"]').count() > 0) pressedInDialog = true;
    await page.getByRole("button", { name, exact: true }).last().click();
  }
  if (scene.wait !== undefined) await page.clock.runFor(scene.wait);
  if (scene.submit === true) await page.getByRole("button", { name: "Continue" }).click();
  if (scene.confirm === true) await page.getByRole("button", { name: "Add this device" }).click();
  if (scene.confirm === true || scene.press?.length === 1 && scene.press[0] === "Cancel setup") return;
  await page.locator('[role="dialog"]').waitFor({ state: "hidden" });
  if (scene.noReply) {
    await page.locator('[role="alert"]:focus').waitFor();
    return;
  }
  if (pressedInDialog) {
    const trigger = page.getByRole("button", { name: /^(Cancel setup|Cancelling…)$/u });
    const target = await trigger.isDisabled() ? page.getByRole("heading", { name: "Set up Duo", exact: true }) : trigger;
    await target.and(page.locator(":focus")).waitFor();
  }
  await page.evaluate(() => {
    const { body } = document;
    body.tabIndex = -1; body.focus({ preventScroll: true }); body.removeAttribute("tabindex");
  });
}

function scene(title: string, input: SignInScene, shows?: string): Story {
  const waits = input.wait !== undefined;
  const ready = shows !== undefined ? `text="${shows}"` : input.confirm === true ? '[role="dialog"]'
    : input.setup !== undefined ? 'h1:has-text("Set up Duo"), h2:has-text("Set up Duo")'
    : input.step === "ready" ? 'button:has-text("Go to dashboard")'
    : input.step === "duo" ? '[aria-label="Duo methods"]' : 'button:has-text("Continue")';
  return { title, render: () => <SignInPage scene={input} />, ready, play: page => play(page, input), ...(waits ? { clock: true as const } : {}) };
}

const STEP = {
  setup: scene("Set up Relay", { step: "setup" }),
  duo: scene("Duo step, nothing started", { step: "duo", draft: duoDraft("idle") }),
  ready: scene("Setup finished, ready for the dashboard", { step: "ready", draft: duoDraft("complete") }),
} satisfies Record<OnboardingStep, Story>;

function startupFailure(title: string): Story {
  return { title, ready: '[data-start-failure-cause]', render: () => <div data-app-root="" data-demo-theme="dark">
    <BootFailureNotice reason={operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE")} />
  </div> };
}

const SESSION = {
  "signed-out": scene("Signed out of a machine with no profile", { step: "setup", session: { state: "signed-out", signUpRequired: true } }),
  error: startupFailure("The session could not be read"),
  cancelling: scene("A log out still settling", { step: "setup", session: { state: "cancelling", operationId: OPERATION } }),
  onboarding: scene("Setup part way through Duo", { step: "duo", draft: duoDraft("pending"), session: duoDraft("pending") }),
  refused: startupFailure("Initial profile read refused"),
} satisfies Record<SessionState, Story>;

type SignInProblem = "authority-unavailable" | "logout-blocked" | "logout-incomplete" | "browser-closure-unproved" | "setup-refused" | "field-errors";
const PROBLEM = {
  "authority-unavailable": scene("Relay could not reach the profile", { step: "setup", authorityUnavailable: true }),
  "logout-blocked": scene("A log out blocked by a running profile", { step: "setup", session: { state: "refused", code: "PROFILE_LOGOUT_BLOCKED" } }),
  "logout-incomplete": scene("A log out that did not finish", { step: "setup", session: { state: "signed-out", logoutIncomplete: true } }),
  "browser-closure-unproved": scene("The last browser was not proved closed", { step: "setup", session: { state: "error", code: ErrorCodeSchema.parse("BROWSER_CLOSURE_UNPROVED") } }),
  "setup-refused": scene("Setup refused", { step: "setup", refuse: true, fill: true, press: ["Continue"] }, "The profile is unavailable."),
  "field-errors": scene("Setup sent empty", { step: "setup", submit: true }),
} satisfies Record<SignInProblem, Story>;

const METHOD = {
  unavailable: scene("Security key cannot be set up from here", { step: "duo", draft: duoDraft("unavailable") }),
  idle: scene("Security key not started", { step: "duo", draft: duoDraft("idle") }),
  pending: scene("Waiting for Duo to add the security key", { step: "duo", draft: duoDraft("pending") }, "Waiting for Duo to add Security key"),
  complete: scene("Security key added", { step: "duo", draft: duoDraft("complete") }),
  unknown: scene("Security key attempt not confirmed", { step: "duo", draft: duoDraft("unknown") },
    "Relay could not confirm your security key. In Duo, remove any device you do not recognize, then start over."),
} satisfies Record<MethodState, Story>;

const withBrowser = (browser: ProfileOnboardingBrowser) => ({ step: "duo", draft: duoDraft("idle", browser) }) as const satisfies SignInScene;
const BROWSER = {
  checking: scene("Checking the setup window", { ...withBrowser({ state: "checking", generation: 1 }), unavailable: true }),
  opening: scene("Opening the setup window", withBrowser({ state: "opening", generation: 1 }), "Opening setup window…"),
  open: scene("Setup window open", withBrowser({ state: "open", generation: 1 })),
  closed: scene("Setup window closed", withBrowser({ state: "closed", generation: 1 })),
  reopening: scene("Reopening the setup window", withBrowser({ state: "reopening", generation: 2 })),
  failed: scene("Setup window failed to open", withBrowser({ state: "failed", generation: 1, code: "DUO_SETUP_OPEN_FAILED" })),
} satisfies Record<BrowserState, Story>;

type InFlight = "creating-profile" | "opening-slow" | "waiting-slow" | "cancel-confirm" | "cancelling" | "cancel-no-reply"
  | "finishing" | "finish-no-reply" | "opening-dashboard";
const ACTION = {
  "creating-profile": scene("Setup sent, waiting for an answer", { step: "setup", fill: true, press: ["Continue"] }, "Setting up…"),
  "opening-slow": scene("Setup window taking longer than usual", { step: "duo", draft: duoDraft("idle", { state: "opening", generation: 1 }), wait: 10_000 }, "Still opening setup window…"),
  "waiting-slow": scene("Duo taking longer than usual", { step: "duo", draft: duoDraft("pending"), wait: 10_000 }, "Still waiting for Duo to add Security key"),
  "cancel-confirm": scene("Asked to confirm cancelling setup", { step: "duo", draft: duoDraft("pending"), press: ["Cancel setup"] }, "Cancel setup?"),
  cancelling: scene("Cancelling setup", { step: "duo", draft: duoDraft("pending"), press: ["Cancel setup", "Cancel setup"] }, "Cancelling…"),
  "cancel-no-reply": scene("No reply to cancelling setup", { step: "duo", noReply: true, draft: duoDraft("pending"), press: ["Cancel setup", "Cancel setup"] },
    "No reply from Relay. Reload the page to check."),
  finishing: scene("Finish setup sent, waiting for an answer", { step: "duo", draft: duoDraft("complete"), press: ["Finish setup"] }, "Finishing…"),
  "finish-no-reply": scene("No reply to Finish setup", { step: "duo", noReply: true, draft: duoDraft("complete"), press: ["Finish setup"] },
    "No reply from Relay. Reload the page to check."),
  "opening-dashboard": scene("Go to dashboard sent, waiting for an answer", { step: "ready", draft: duoDraft("complete"), press: ["Go to dashboard"] }, "Opening dashboard…"),
} satisfies Record<InFlight, Story>;

type SetupWindow = "not-started" | "key-pending" | "still-waiting" | "key-complete" | "key-failed" | "duo-page" | "duo-confirm"
  | "reenrol-switching" | "reenrol-waiting" | "reenrol-uncertain" | "reenrol-cancelling";
const busySwitch = "Relay will switch to the new key when this profile is idle. Busy with 1 run, 2 artifacts.";
const uncertainSwitch = "The Duo switch may not have finished. If the profile stays closed, restart Relay.";
const SETUP = {
  "not-started": scene("Setup window, nothing started", { setup: "fast", draft: duoDraft("idle") }),
  "key-pending": scene("Setup window waiting for the security key", { setup: "fast", draft: duoDraft("pending") }),
  "still-waiting": scene("Setup window waiting longer than usual", { setup: "fast", draft: duoDraft("pending"), wait: 10_000 }, "Still waiting for Duo."),
  "key-complete": scene("Setup window with the security key added", { setup: "fast", draft: duoDraft("complete") }),
  "key-failed": scene("Setup window with the key not confirmed", { setup: "fast", draft: duoDraft("unknown") }),
  "duo-page": scene("Setup window on the Duo page", { setup: "duo", draft: duoDraft("pending") }),
  "duo-confirm": scene("Asked to confirm the device Duo added", { setup: "duo", draft: duoDraft("pending"), confirm: true }),
  "reenrol-switching": scene("Switching to the new key", { setup: "fast", reenrol: true, draft: duoDraft("complete"), press: ["Use new key"] }, "Switching…"),
  "reenrol-waiting": scene("Waiting for profile work before switching keys", { setup: "fast", reenrol: true, draft: duoDraft("complete"),
    reenrolSwitch: { waiting: true, switching: false, feedback: busySwitch } }, busySwitch),
  "reenrol-uncertain": scene("The Duo switch outcome is uncertain", { setup: "fast", reenrol: true, draft: duoDraft("complete"),
    reenrolSwitch: { waiting: false, switching: false, feedback: uncertainSwitch } }, uncertainSwitch),
  "reenrol-cancelling": scene("Cancelling setting Duo up again", { setup: "fast", reenrol: true, draft: duoDraft("complete"), press: ["Cancel setup"] }, "Cancelling…"),
} satisfies Record<SetupWindow, Story>;

export const SIGN_IN_STORIES = defineSurface("sign-in", { step: STEP, session: SESSION, problem: PROBLEM, method: METHOD, browser: BROWSER, action: ACTION, setup: SETUP });
