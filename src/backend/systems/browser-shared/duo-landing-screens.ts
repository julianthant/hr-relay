import type { Page } from "playwright";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import { systemClock } from "../../../rules/time/clock.js";
import { recordBrowserAction } from "./action-notes.js";
import { isDuoOrigin } from "./authenticated-application.js";
import { BrowserLoginError, DuoTerminalRefusalError, type SystemLoginContext } from "./login-contract.js";

const DUO_TRUST_TEXT = "Yes, this is my device";
const DUO_DEVICE_FACTOR = /use touch id|use your security key|verify your identity using this device/iu;
const DUO_PUSH_PENDING = /pushed a (?:login )?request|check for a duo push|sent a request|enter code/iu;
const DUO_PUSH_CONTROL = /duo push|send me a push/iu;
const DUO_OTHER_OPTIONS = /other options|other methods/iu;

const DUO_SCREEN_LINES = 12;
const DUO_SCREENS: readonly (readonly [string, RegExp])[] = [
  ["device trust", /yes, this is my device|is this your device/iu],
  ["push sent", DUO_PUSH_PENDING],
  ["security-key prompt", DUO_DEVICE_FACTOR],
  ["method list", DUO_PUSH_CONTROL],
];

class DuoLandingScreen extends Error {
  constructor(readonly lines: readonly string[], options: ErrorOptions) {
    super(`Duo screen: ${lines.join(" | ")}`, options);
    this.name = "DuoLandingScreen";
  }
}

type DuoScreenRead = PromiseSettledResult<readonly string[]>;

export function withDuoScreen(read: DuoScreenRead | undefined, cause: unknown): unknown {
  return read?.status === "fulfilled" && read.value.length > 0 ? new DuoLandingScreen(read.value, { cause }) : cause;
}

export async function readDuoScreen(page: Page): Promise<DuoScreenRead> {
  const [read] = await Promise.allSettled([describeDuoScreen(page)]);
  return read;
}

async function describeDuoScreen(page: Page): Promise<readonly string[]> {
  if (!isDuoOrigin(URL.parse(page.url()))) return [];
  const body = await page.locator("body").innerText();
  const kind = DUO_SCREENS.find(([, text]) => text.test(body))?.[0] ?? "unrecognized";
  const lines = body.split("\n").map(text => text.replace(/\s+/gu, " ").trim().replace(/\d/gu, "#").slice(0, 80)).filter(text => text !== "");
  const frames = page.frames().length - 1;
  return [`screen: ${kind}`, ...(lines.length === 0 ? ["body: blank"] : [...new Set(lines)].slice(0, DUO_SCREEN_LINES)), ...(frames > 0 ? [`frames: ${String(frames)}`] : [])];
}

type LandingWait = Readonly<{ deadline: number; isWaiting: () => boolean; ownClick: (operation: Promise<void>) => void }>;

export function duoTerminalRefusal(system: BrowserSystemId, context: Pick<SystemLoginContext, "config">,
  duoUrl: string, failure: Readonly<{ options?: ErrorOptions; title?: string }> = {}): BrowserLoginError {
  const { options } = failure, detail = ERROR_CATALOG.DUO_TERMINAL_REFUSAL.text;
  if (context.config.features.duoWebAuthn) return new DuoTerminalRefusalError(system, detail, duoUrl, failure);
  return new BrowserLoginError(system, "duo-clearance", detail, { observedUrl: duoUrl, options, code: "DUO_TERMINAL_REFUSAL" });
}

const pending = (): Promise<never> => new Promise<never>(() => undefined);

export async function observeDuoScreens(system: BrowserSystemId, context: SystemLoginContext, wait: LandingWait): Promise<never> {
  return await Promise.race([observeDuoTrustPrompt(system, context, wait), observeDuoPushChoice(system, context, wait)]);
}

async function observeDuoTrustPrompt(system: BrowserSystemId, context: SystemLoginContext, wait: LandingWait): Promise<never> {
  const { deadline, isWaiting, ownClick } = wait;
  context.assertCurrent();
  const control = context.page.getByText(DUO_TRUST_TEXT).first();
  const remaining = (): number => Math.max(1, deadline - systemClock.monotonicMs());
  try {
    await control.waitFor({ state: "visible", timeout: remaining() });
    context.assertCurrent();
  } catch {
    context.assertCurrent();
    return await pending();
  }
  if (!isWaiting() || !isDuoOrigin(URL.parse(context.page.url()))) return await pending();
  const click = (async (): Promise<void> => {
    try {
      await control.click({ timeout: remaining() });
      context.assertCurrent();
      recordBrowserAction("clicked", "duo.trust-browser");
    } catch (error) {
      throw new BrowserLoginError(system, "duo-clearance", "the Duo device trust control could not be clicked", { observedUrl: "", options: { cause: error } });
    }
  })();
  ownClick(click);
  await click;
  return await pending();
}

function namedControl(context: SystemLoginContext, name: RegExp) {
  return context.page.getByRole("link", { name }).or(context.page.getByRole("button", { name })).first();
}

async function choosePush(context: SystemLoginContext, push: ReturnType<typeof namedControl>, timeout: () => number): Promise<void> {
  if (!await push.isVisible()) {
    await context.page.keyboard.press("Escape");
    await namedControl(context, DUO_OTHER_OPTIONS).click({ timeout: timeout() });
    await push.waitFor({ state: "visible", timeout: timeout() });
  }
  await push.click({ timeout: timeout() });
}

async function observeDuoPushChoice(system: BrowserSystemId, context: SystemLoginContext, wait: LandingWait): Promise<never> {
  if (context.config.features.duoWebAuthn) return await pending();
  const { page } = context;
  const push = namedControl(context, DUO_PUSH_CONTROL);
  const remaining = (): number => Math.max(1, wait.deadline - systemClock.monotonicMs());
  try {
    await page.getByText(DUO_DEVICE_FACTOR).first().or(push).first().waitFor({ state: "visible", timeout: remaining() });
    context.assertCurrent();
  } catch {
    context.assertCurrent();
    return await pending();
  }
  if (!wait.isWaiting() || !isDuoOrigin(URL.parse(page.url()))
    || await page.getByText(DUO_PUSH_PENDING).filter({ visible: true }).count() > 0) return await pending();
  const click = (async (): Promise<void> => {
    try {
      await choosePush(context, push, remaining);
      context.assertCurrent();
      recordBrowserAction("clicked", "duo.push");
    } catch (error) {
      throw new BrowserLoginError(system, "duo-clearance", "Duo Push could not be chosen", { observedUrl: "", options: { cause: error } });
    }
  })();
  wait.ownClick(click);
  await click;
  return await pending();
}
