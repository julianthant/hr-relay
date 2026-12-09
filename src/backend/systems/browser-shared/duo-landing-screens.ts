import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import { systemClock } from "../../../rules/time/clock.js";
import { recordBrowserAction } from "./action-notes.js";
import { isDuoOrigin } from "./authenticated-application.js";
import { BrowserLoginError, DuoTerminalRefusalError, type SystemLoginContext } from "./login-contract.js";

const DUO_TRUST_TEXT = "Yes, this is my device";

export function duoTerminalRefusal(system: BrowserSystemId, context: Pick<SystemLoginContext, "config">,
  duoUrl: string, failure: Readonly<{ options?: ErrorOptions; title?: string }> = {}): BrowserLoginError {
  const { options, title } = failure, detail = ERROR_CATALOG.DUO_TERMINAL_REFUSAL.text;
  if (context.config.features.duoWebAuthn) return new DuoTerminalRefusalError(system, detail, duoUrl, options, title);
  return new BrowserLoginError(system, "duo-clearance", detail, duoUrl, options, "DUO_TERMINAL_REFUSAL");
}

const pending = (): Promise<never> => new Promise<never>(() => undefined);

export async function observeDuoTrustPrompt(
  system: BrowserSystemId,
  context: SystemLoginContext,
  wait: Readonly<{ deadline: number; isWaiting: () => boolean; ownClick: (operation: Promise<void>) => void }>,
): Promise<never> {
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
      throw new BrowserLoginError(system, "duo-clearance", "the Duo device trust control could not be clicked", "", { cause: error });
    }
  })();
  ownClick(click);
  await click;
  return await pending();
}
