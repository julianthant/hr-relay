import type { Page } from "@playwright/test";
import type { ProfileOnboardingBrowser, ProfileOnboardingMethodState, PublicProfileState } from "../../../../../../src/models/profiles/public-profile.js";
import { BootFailureNotice } from "../../../../../../src/dashboard/app/dashboard-screen.js";
import { operatorFailureSentence } from "../../../../../../src/models/failures/error-catalog.js";
import { TooltipProvider } from "../../../../../../src/dashboard/ds/ui.js";
import { Onboarding } from "../../../../../../src/dashboard/surfaces/shell/onboarding.js";
import { OnboardingSetup } from "../../../../../../src/dashboard/surfaces/shell/onboarding-setup.js";
import { type OnboardingStep } from "../../../../../../src/dashboard/surfaces/shell/onboarding-model.js";
import { duoDraft, sceneStubPort, type SignInScene } from "../../../../fixtures/dashboard/sign-in-story-fixtures.js";
import { defineSurface, type Story } from "../story-catalogue.js";

type MethodState = ProfileOnboardingMethodState["state"];
type BrowserState = ProfileOnboardingBrowser["state"];
type SessionState = Exclude<PublicProfileState["state"], "active">;
const noop = () => undefined;

function SignInPage({ scene }: { scene: SignInScene }) {
  const port = sceneStubPort(scene);
  return <div data-app-root="" data-demo-theme="dark" className="flex h-screen min-h-[var(--ds-h-desktop-min)] min-w-[var(--ds-w-desktop-min)] flex-col overflow-hidden bg-[color:var(--ds-surface-page)] text-[color:var(--ds-fg)]">
    <TooltipProvider>{scene.setup !== undefined
      ? <OnboardingSetup page={scene.setup} port={port} />
      : <Onboarding step={scene.step ?? "duo"} onDashboard={noop} port={port} />}</TooltipProvider>
  </div>;
}

async function play(page: Page, scene: SignInScene): Promise<void> {
  let pressedInDialog = false;
  for (const name of scene.press ?? []) {
    if (await page.locator('[role="dialog"]').count() > 0) pressedInDialog = true;
    await page.getByRole("button", { name, exact: true }).last().click();
  }
  if (scene.press?.[0] === "Show window") await page.mouse.move(1, 1);
  if (scene.wait !== undefined) await page.clock.runFor(scene.wait);
  if (scene.confirm === true) return page.getByRole("button", { name: "Add this device" }).click();
  if (scene.press?.length === 1 && scene.press[0] === "Cancel setup") return;
  await settleFocus(page, scene, pressedInDialog);
}

async function settleFocus(page: Page, scene: SignInScene, pressedInDialog: boolean) {
  await page.locator('[role="dialog"]').waitFor({ state: "hidden" });
  if (scene.noReply && !scene.setup && scene.press?.[0] !== "Show window") {
    await page.locator('[role="alert"] :focus').waitFor();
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
    : '[aria-label="Duo methods"]';
  return { title, render: () => <SignInPage scene={input} />, ready, play: page => play(page, input), ...(waits ? { clock: true as const } : {}) };
}

const STEP = {
  duo: scene("Duo step, nothing started", { step: "duo", draft: duoDraft("idle") }),
  ready: scene("Setup finished, ready for the dashboard", { step: "ready", draft: duoDraft("complete") }),
} satisfies Record<OnboardingStep, Story>;

function startupFailure(title: string, reason = operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE")): Story {
  return { title, ready: '[data-start-failure-cause]', render: () => <div data-app-root="" data-demo-theme="dark">
    <BootFailureNotice reason={reason} />
  </div> };
}

const SESSION = {
  "signed-out": startupFailure("No workspace authority"),
  error: startupFailure("The session could not be read"),
  cancelling: startupFailure("Workspace closure still settling", operatorFailureSentence("PROFILE_LOGOUT_BLOCKED")),
  onboarding: scene("Interrupted legacy Duo setup", { step: "duo", draft: duoDraft("pending") }),
  refused: startupFailure("Initial profile read refused"),
} satisfies Record<SessionState, Story>;

type SignInProblem = "authority-unavailable" | "logout-blocked" | "logout-incomplete" | "browser-closure-unproved";
const PROBLEM = {
  "authority-unavailable": startupFailure("Relay could not reach the workspace"),
  "logout-blocked": startupFailure("Workspace closure blocked by a running profile", operatorFailureSentence("PROFILE_LOGOUT_BLOCKED")),
  "logout-incomplete": startupFailure("Workspace closure did not finish", operatorFailureSentence("PROFILE_LOGOUT_INCOMPLETE")),
  "browser-closure-unproved": startupFailure("The last browser was not proved closed", operatorFailureSentence("BROWSER_CLOSURE_UNPROVED")),
} satisfies Record<SignInProblem, Story>;

const METHOD = {
  unavailable: scene("Security key cannot be set up from here", { step: "duo", draft: duoDraft("unavailable") }),
  idle: scene("Security key not started", { step: "duo", draft: duoDraft("idle") }),
  pending: scene("Waiting for Duo to add the security key", { step: "duo", draft: duoDraft("pending") }, "Waiting for Duo to add Security key"),
  complete: scene("Security key added", { step: "duo", draft: duoDraft("complete") }),
  unknown: scene("Security key attempt not confirmed", { step: "duo", draft: duoDraft("unknown") },
    "Remove unfamiliar devices, then restart setup in Relay"),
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

type InFlight = "show-failed" | "opening-slow" | "waiting-slow" | "cancel-confirm" | "cancelling" | "cancel-no-reply"
  | "finishing" | "finish-no-reply" | "opening-dashboard";
const ACTION = {
  "opening-slow": scene("Setup window taking longer than usual", { step: "duo", draft: duoDraft("idle", { state: "opening", generation: 1 }), wait: 10_000 }, "Still opening setup window…"),
  "waiting-slow": scene("Duo taking longer than usual", { step: "duo", draft: duoDraft("pending"), wait: 10_000 }, "Still waiting for Duo to add Security key"),
  "cancel-confirm": scene("Asked to confirm cancelling setup", { step: "duo", draft: duoDraft("pending"), press: ["Cancel setup"] }, "Cancel setup?"),
  cancelling: scene("Cancelling setup", { step: "duo", draft: duoDraft("pending"), press: ["Cancel setup", "Cancel setup"] }, "Cancelling…"),
  "cancel-no-reply": scene("No reply to cancelling setup", { step: "duo", noReply: true, draft: duoDraft("pending"), press: ["Cancel setup", "Cancel setup"] },
    "No reply from Relay, reload to check"),
  finishing: scene("Finish setup sent, waiting for an answer", { step: "duo", draft: duoDraft("complete"), press: ["Finish setup"] }, "Finishing…"),
  "finish-no-reply": scene("No reply to Finish setup", { step: "duo", noReply: true, draft: duoDraft("complete"), press: ["Finish setup"] },
    "No reply from Relay, reload to check"),
  "show-failed": scene("Show window failed", { draft: duoDraft("idle"), press: ["Show window"], noReply: true }, "Select Show window to try again"),
  "opening-dashboard": scene("Go to dashboard sent, waiting for an answer", { step: "ready", draft: duoDraft("complete"), press: ["Go to dashboard"] }, "Opening dashboard…"),
} satisfies Record<InFlight, Story>;

type SetupWindow = "start-lost" | "start-pending" | "not-started" | "key-pending" | "still-waiting" | "key-complete" | "key-failed" | "duo-page" | "duo-confirm"
  | "reenrol-switching" | "reenrol-waiting" | "reenrol-uncertain" | "reenrol-cancelling"
  | "first-key-interrupted" | "first-key-cancelling" | "first-key-cancellation-unverified" | "key-unavailable" | "read-failed" | "device-observed" | "single-run" | "cancel-unknown";
const busySwitch = "Switches when current work is done";
const uncertainSwitch = operatorFailureSentence("PROFILE_DUO_REENROL_UNCERTAIN");
const SETUP = {
  "start-pending": scene("Waiting for a method", { setup: "fast", reenrol: true, draft: duoDraft("idle"), press: ["Add this device"] }, "Stop"),
  "start-lost": scene("No reply to Add this device", { setup: "fast", reenrol: true, noReply: true, draft: duoDraft("idle"),
    press: ["Add this device"] }, "Check the setup status before continuing"),
  "not-started": scene("Setup window, nothing started", { setup: "fast", draft: duoDraft("idle") }),
  "key-pending": scene("Setup window waiting for the security key", { setup: "fast", draft: duoDraft("pending") }),
  "still-waiting": scene("Setup window waiting longer than usual", { setup: "fast", draft: duoDraft("pending"), wait: 10_000 }, "Still waiting for Duo"),
  "key-complete": scene("Setup window with the security key added", { setup: "fast", draft: duoDraft("complete") }),
  "key-failed": scene("Setup window with the key not confirmed", { setup: "fast", draft: duoDraft("unknown") }),
  "duo-page": scene("Setup window on the Duo page", { setup: "duo", draft: duoDraft("pending") }),
  "duo-confirm": scene("Asked to confirm the device Duo added", { setup: "duo", draft: duoDraft("pending"), confirm: true }),
  "reenrol-switching": scene("Switching to the new key", { setup: "fast", reenrol: true, draft: duoDraft("complete"), press: ["Use new key"] }, "Switching…"),
  "reenrol-waiting": scene("Waiting for profile work before switching keys", { setup: "fast", reenrol: true, draft: duoDraft("complete"),
    reenrolSwitch: { waiting: true, switching: false, feedback: busySwitch } }, busySwitch),
  "reenrol-uncertain": scene("The Duo switch outcome is uncertain", { setup: "fast", reenrol: true, draft: duoDraft("complete"),
    reenrolSwitch: { waiting: false, switching: false, held: true, feedback: uncertainSwitch } }, uncertainSwitch),
  "reenrol-cancelling": scene("Cancelling setting Duo up again", { setup: "fast", reenrol: true, draft: duoDraft("complete"), press: ["Cancel setup"] }, "Cancelling…"),
  "first-key-interrupted": scene("Interrupted first Duo setup", { setup: "fast", cancelOnly: true }, "Interrupted Duo setup"),
  "first-key-cancelling": scene("Cancelling interrupted first Duo setup", { setup: "fast", cancelOnly: true, press: ["Cancel setup"] }, "Cancelling…"),
  "first-key-cancellation-unverified": scene("First Duo cancellation could not be verified", { setup: "fast", cancelOnly: true,
    reenrolSwitch: { waiting: false, switching: false, held: true, feedback: "Could not confirm the cancellation" } },
  "Could not confirm the cancellation"),
  "key-unavailable": scene("Security key unavailable in the setup window", { setup: "fast", draft: duoDraft("unavailable") }, "Return to Relay to check setup"),
  "device-observed": scene("Duo observed this device", { setup: "duo", confirm: true,
    draft: { ...duoDraft("pending"), methods: { key: { ...duoDraft("pending").methods.key, ceremonyObserved: true } } } }),
  "single-run": scene("Waiting for one run", { setup: "fast", reenrol: true, draft: duoDraft("complete"),
    reenrolSwitch: { waiting: true, switching: false, feedback: "Switches after 1 run" } }, "Switches after 1 run"),
  "cancel-unknown": scene("Could not confirm cancellation", { setup: "fast", reenrol: true, draft: duoDraft("complete"),
    reenrolSwitch: { held: true, waiting: false, switching: false, feedback: "Could not confirm the cancellation" } }, "Could not confirm the cancellation"),
  "read-failed": scene("Could not read setup status", { setup: "fast", draft: duoDraft("idle"), unavailable: true }, "Could not read the setup status, retrying"),
} satisfies Record<SetupWindow, Story>;

export const SIGN_IN_STORIES = defineSurface("sign-in", { step: STEP, session: SESSION, problem: PROBLEM, method: METHOD, browser: BROWSER, action: ACTION, setup: SETUP });
