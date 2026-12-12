import { createSystemSessionTestWorld } from "../../../support/helpers/backend/system-session-world.js";
import assert from "node:assert/strict";
import { vi } from "vitest";
import { type FakeCookie, type FakePageScript } from "../../../support/helpers/browser/fake-login-page.js";

const { CONFIG, CREDENTIALS, SSO, NO_SIGN_IN_FORMS, contextFor: fixtureContextFor } = createSystemSessionTestWorld();
export { CREDENTIALS, SSO, NO_SIGN_IN_FORMS };

export const UCPATH_APP = "https://ucphrprdpub.universityofcalifornia.edu/psc/ucphrprd/EMPLOYEE/HRMS/c/app";
export const UCPATH_ENTRY = CONFIG.urls.ucpath.prod.smartHr;
export const UCPATH_PORTAL = CONFIG.urls.ucpath.prod.login;
export const UCPATH_PUBLIC_PORTAL = "https://ucpath.universityofcalifornia.edu/";

export const DISCOVERY = "https://ucpath.universityofcalifornia.edu/ucpathdiscovery/disco?entity=ucsd";

export const PS_TOKEN: FakeCookie = {
  name: "PS_TOKEN",
  domain: "ucphrprdpub.universityofcalifornia.edu",
  value: "opaque",
};

export async function contextFor(script: FakePageScript, signal?: AbortSignal, portalHref: string | null = null) {
  const fixture = await fixtureContextFor(script, signal);
  const { page } = fixture.context;
  const getByRole = page.getByRole.bind(page);
  vi.spyOn(page, "getByRole").mockImplementation((role, options) => {
    const locator = getByRole(role, options);
    if (role === "button" && options?.name instanceof RegExp && options.name.test("Log in to UCPath")) {
      Reflect.set(locator, "getAttribute", async () => portalHref);
    }
    if (role === "link" && options?.name === "University of California, San Diego") {
      const activate = locator.click.bind(locator);
      Reflect.set(locator, "press", async (key: string) => {
        assert.equal(key, "Enter");
        await activate();
      });
      if (portalHref !== null) vi.spyOn(locator, "click").mockRejectedValue(new Error("backgrounded campus link cannot be clicked"));
    }
    return locator;
  });
  return fixture;
}
