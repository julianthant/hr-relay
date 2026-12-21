import { resolveSystemLoginUrl } from "../../../models/config/instance.js";
import { defineVerifiedLoginRecipe } from "../browser-shared/authenticated-application.js";
import type { AuthenticatedApplicationVerifier } from "../browser-shared/login-contract.js";
import { raceCancellation, submitSsoForm, verifyUcsdAuthenticatedApplication, waitForAuthenticatedLanding, waitForSsoForm } from "../browser-shared/ucsd-sso.js";
import { subject, inquiryRoute as appUrl } from "./driver/ui-registry.js";

export const verifyServicenowAuthenticatedApplication: AuthenticatedApplicationVerifier = context => verifyUcsdAuthenticatedApplication("servicenow", context.page, {
  assertCurrent: context.assertCurrent, urlIsApplication: appUrl, urlRefusal: "The ServiceNow application route is missing.",
  positive: async () => {
    context.assertCurrent();
    const field = subject(context.page);
    const count = await field.count();
    context.assertCurrent();
    const visible = count === 1 && await field.isVisible();
    context.assertCurrent();
    return { holds: visible, detail: visible ? "ServiceNow rendered its HR inquiry subject." : "The ServiceNow HR inquiry subject is missing or ambiguous." };
  },
});
export const servicenowLoginRecipe = defineVerifiedLoginRecipe({
  system: "servicenow", verify: verifyServicenowAuthenticatedApplication,
  navigate: async context => { await raceCancellation(() => context.page.goto(resolveSystemLoginUrl(context.config, "servicenow", context.instance, context.label),
    { waitUntil: "domcontentloaded", timeout: context.config.timeouts.navigationMs }), "servicenow", "navigate-login-entry", context); },
  ceremony: async (context, token) => {
    await waitForSsoForm("servicenow", context, token);
    await submitSsoForm("servicenow", context, token);
    await waitForAuthenticatedLanding("servicenow", context, token, { landed: appUrl, timeoutMs: context.config.timeouts.duoApprovalSeconds * 1000 });
  },
});
