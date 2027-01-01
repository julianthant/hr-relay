import { registerHooks } from "node:module";
import { URL } from "node:url";

const remoteContract = new URL("../../../../src/models/systems/i9/create-remote-record.ts", import.meta.url).href;
const fixtureContract = new URL("../../fixtures/onboarding-remote.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url === remoteContract && context.parentURL !== fixtureContract) {
      return nextResolve(fixtureContract, context);
    }
    return resolved;
  },
});
