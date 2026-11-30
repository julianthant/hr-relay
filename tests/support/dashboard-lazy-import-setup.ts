import { afterEach, vi } from "vitest";

afterEach(async ({ task }) => {
  const path = task.file.name;
  if (path.startsWith("tests/dashboard/") || path.startsWith("tests/support/helpers/dashboard/")) {
    await vi.dynamicImportSettled();
  }
});
