import { createBoundProfileCredentialStore } from "../synthetic-database-admission.js";
import { vi } from "vitest";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import * as profiles from "../../../../src/backend/profiles/profile-session.js";
import { historicalPorts } from "./historical-draft.js";

const create = profiles.createProfileSessionPorts;

export function captureHistoricalSession(admission: Parameters<typeof composeProfileRuntime>[0]["admission"]) {
  const existing = vi.isMockFunction(profiles.createProfileSessionPorts);
  const capture = existing ? vi.mocked(profiles.createProfileSessionPorts) : vi.spyOn(profiles, "createProfileSessionPorts");
  const previous = capture.getMockImplementation() ?? create;
  const drafts: ReturnType<typeof historicalPorts>["session"]["signUp"][] = [];
  capture.mockImplementation((input: Parameters<typeof create>[0]) => {
    if (input.admission !== admission) return previous(input);
    const { session: { signUp, ...session }, settlement } = historicalPorts(input, createBoundProfileCredentialStore);
    drafts.push(signUp);
    return { session: Object.freeze(session), settlement };
  });
  return {
    draft() {
      const [draft] = drafts;
      if (drafts.length !== 1 || !draft) throw new Error("historical fixture requires one session owner");
      return draft;
    },
    [Symbol.dispose]() {
      if (existing) capture.mockImplementation(previous);
      else capture.mockRestore();
    },
  };
}

export function composeHistoricalRuntime(input: Parameters<typeof composeProfileRuntime>[0]) {
  using capture = captureHistoricalSession(input.admission);
  const runtime = composeProfileRuntime(input);
  return { ...runtime, historical: { ...runtime.storage.session, signUp: capture.draft() } };
}
