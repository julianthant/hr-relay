import { act } from "react";

export async function loadLazyPages(): Promise<void> {
  await act(async () => {
    await Promise.all([
      import("../../../../src/dashboard/surfaces/settings/settings.js"),
      import("../../../../src/dashboard/surfaces/activity/activity.js"),
      import("../../../../src/dashboard/surfaces/explorer/explorer.js"),
      import("../../../../src/dashboard/surfaces/shell/assistant-panel.js"),
      import("../../../../src/dashboard/surfaces/run-start/run-launch.js"),
      import("../../../../src/dashboard/surfaces/run-detail/identity/run-identity.js"),
      import("../../../../src/dashboard/surfaces/shell/onboarding-setup.js"),
    ]);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}
