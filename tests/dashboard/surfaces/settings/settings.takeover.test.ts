import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe,it } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { buildSettingsNav,resolveSettingsSection } from "../../../../src/dashboard/surfaces/settings/settings-model.js";
import { SettingsPage } from "../../../../src/dashboard/surfaces/settings/settings.js";

describe("curly quotes around a section name (unit F4b finding 3)", () => {
  it("opens the first section for an unknown section name, without a refusal or &quot;", () => {
    const resolution = resolveSettingsSection(buildSettingsNav(), "budgets");
    assert.equal(resolution.state, "unknown");
    const markup = renderToStaticMarkup(createElement(DashboardClientProvider, {
      client: {} as DashboardClient,
      children: createElement(SettingsPage, {
        navigation: { section: "budgets", onClose: () => undefined, onSection: () => undefined },
        profile: { actorId: "local-operator", profileName: "Synthetic Operator", descriptorFingerprint: "a".repeat(64) },
      }),
    }));
    assert.doesNotMatch(markup, /No such settings section/u);
    assert.ok(!markup.includes("budgets"), markup);
    assert.ok(!markup.includes("&quot;budgets&quot;"), markup);
  });
});
