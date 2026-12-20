import { vi } from "vitest";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { contexts, historicalSession } from "./historical-draft.js";

export function captureHistoricalSession(admission: Parameters<typeof composeProfileRuntime>[0]["admission"]) {
  const capture = vi.spyOn(contexts, "createSessionContext");
  return {
    draft() {
      const owner = capture.mock.results.filter(result => result.type === "return" && result.value.admission === admission);
      const [result] = owner;
      if (owner.length !== 1 || result?.type !== "return") throw new Error("historical fixture requires one session owner");
      return historicalSession(result.value).signUp;
    },
    [Symbol.dispose]() { capture.mockRestore(); },
  };
}

export function composeHistoricalRuntime(input: Parameters<typeof composeProfileRuntime>[0]) {
  using capture = captureHistoricalSession(input.admission);
  const runtime = composeProfileRuntime(input);
  return { ...runtime, historical: { ...runtime.storage.session, signUp: capture.draft() } };
}
