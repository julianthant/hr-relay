import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimePreflightRunnerFactory } from "../../src/backend/app/preflight/runtime-runners.js";
import { SEEDED_FOLDER_MARKERS, validateSeededStoreDirectory } from "../../src/backend/app/config/launch-workspace.js";
import { useCopySigninFixtureWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import type { ProfileOnboardingDuoProvider } from "../../src/backend/profiles/onboarding-duo.js";
import type { DuoCeremonyGateFactory } from "../../src/backend/runtime/gates/duo-ceremony-gate.js";
import { requiredPreflightChecks } from "../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS } from "../../src/models/runtime/runtime-dependencies.js";

export class InteractiveRehearsalRefusedError extends Error {
  constructor(boundary: "duo" | "workflow" | "scenario" | "preflight") {
    super(`interactive-rehearsal-${boundary}-refused`);
    this.name = "InteractiveRehearsalRefusedError";
  }
}

const refuseDuo = (): Promise<never> => Promise.reject(new InteractiveRehearsalRefusedError("duo"));

export function openInteractiveStore(directory: string): "everyday" {
  validateSeededStoreDirectory(directory);
  if (readFileSync(join(directory, SEEDED_FOLDER_MARKERS.store), "utf8").trim() !== "everyday") throw new InteractiveRehearsalRefusedError("scenario");
  useCopySigninFixtureWorkspace(directory);
  return "everyday";
}

export const simulatedPreflight: RuntimePreflightRunnerFactory = input => requiredPreflightChecks(input.scope.requestedCapabilities).map(check => {
  const spec = PREFLIGHT_CHECKS.find(candidate => candidate.id === check);
  if (spec === undefined) throw new InteractiveRehearsalRefusedError("preflight");
  return { check, kind: spec.runner, async run() { return { check, state: "healthy" as const, summary: "Simulated for this rehearsal." }; } };
});

export const refusedDuoSetup: ProfileOnboardingDuoProvider = Object.freeze({
  async stop() {},
  showBrowser: refuseDuo,
  openPortal: refuseDuo,
  async closeBrowser() { return { state: "closed" as const }; },
  start: refuseDuo,
  async cancel() { return { state: "closed" as const }; },
});

export const refusedDuoCeremonies: DuoCeremonyGateFactory = Object.freeze({
  openGate: () => ({ withCeremony: refuseDuo, retainedForRecovery: () => false, dispose: () => undefined }),
});
