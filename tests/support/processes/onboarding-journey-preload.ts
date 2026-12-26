import { registerHooks } from "node:module";

const fixture = new URL("../fixtures/onboarding-remote.ts", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL !== fixture && specifier.endsWith("/i9/create-remote-record.js")) {
    return { url: fixture, shortCircuit: true };
  }
  return nextResolve(specifier, context);
} });
