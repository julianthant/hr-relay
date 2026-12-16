import type { FakePageScript } from "./fake-login-page.js";

type FakeElementName = keyof NonNullable<FakePageScript["elements"]>;

function classifySelector(argument: string): FakeElementName | undefined {
  if (argument === "#divSearchOptions") return "i9-search-options";
  if (argument === "#dropdownlist") return "i9-campus";
  if (argument === 'input[type="submit"][value*="Continue Log In"], button:has-text("Continue Log In")') return "training-reminder";
  if (argument.includes("_eventId_proceed")) return "sso-submit";
  if (argument === "select" || argument.includes("authtype")) return "login-type-select";
  if (argument.includes("ssousername")) return "sso-username";
  if (argument.includes("ssopassword")) return "sso-password";
  if (argument.includes("#userid")) return "peoplesoft-signon";
  if (argument.includes("#username")) return "communities-login";
  if (argument.includes("menuitem")) return "kuali-app-chrome";
  return undefined;
}

export function classify(kind: string, argument: string): FakeElementName | undefined {
  if (kind === "locator") return classifySelector(argument);
  if (kind === "role") return classifyRole(argument);
  if (kind === "label" && /account id|user ?name|email address/i.test(argument)) return "sso-username";
  if (kind === "label" && /password/i.test(argument)) return "sso-password";
  if (kind === "text" && /stale request/i.test(argument)) return "stale-request";
  if (kind === "text" && /cancell?ed/i.test(argument) && /timed out/i.test(argument)) return "duo-refusal";
  return undefined;
}

function classifyRole(argument: string): FakeElementName | undefined {
  if (argument === "Tracker I-9 Complete Application") return "i9-launch";
  if (argument === "Select") return "i9-campus-select";
  if (argument === "Dismiss the Notification") return "i9-training-dismiss";
  if (argument === "Yes") return "i9-training-confirm";
  if (/university of california, san diego/i.test(argument)) return "campus-link";
  if (/log in to ucpath/i.test(argument)) return "portal-login";
  return undefined;
}
