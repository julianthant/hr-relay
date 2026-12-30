import { registerHooks } from "node:module";

const fixture = new URL("../fixtures/kronos-pay-rule-save.ts", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL !== fixture && specifier.endsWith("/new-kronos/save-pay-rule.js")) {
    return { url: fixture, shortCircuit: true };
  }
  return nextResolve(specifier, context);
} });
