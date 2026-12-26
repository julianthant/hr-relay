import { prepareWindowsRuntime } from "../../../scripts/build/windows-runtime.js";

await prepareWindowsRuntime(process.argv[2], {
  "observer-probe": "tests/electron/bundle/windows-runtime-probe.ts",
  "fake-keyring": "tests/support/helpers/credential-keychain-fake.ts",
});
