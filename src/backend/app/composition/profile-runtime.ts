import {
  composeProfileRuntime as composeRuntime,
  composeSelectedProfileStorage as composeSelectedStorage,
} from "../../profiles/profile-runtime.js";
import { composeProfileSettings } from "./dashboard/settings.js";
import { assertProfileBrowserRoot, composeProfileClosureInventory } from "./profile-credential-inventory.js";
import { attachStorageSlowOperations, createSlowOperationEvents } from "./storage-compose.js";

const dependencies = {
  assertProfileBrowserRoot, composeProfileClosureInventory, composeProfileSettings,
  attachStorageSlowOperations, createSlowOperationEvents,
};

export const composeProfileRuntime = composeRuntime.bind(undefined, dependencies);
export const composeSelectedProfileStorage = composeSelectedStorage.bind(undefined, dependencies);
