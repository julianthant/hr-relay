import { launchSettingsFixture } from "./settings-story-fixtures.js";
import { createFixtureSettingsSetup } from "../../helpers/dashboard/profiles/fixture-settings-setup.js";
import { FIXTURE_NOW } from "./fixture-identity.js";

export const {
  fixtureSettingsDocument,
  FIXTURE_EDITABLE_SETTINGS
} = createFixtureSettingsSetup( {
  FIXTURE_NOW
});

export const FIXTURE_LAUNCH_SETTINGS = launchSettingsFixture(FIXTURE_EDITABLE_SETTINGS);
