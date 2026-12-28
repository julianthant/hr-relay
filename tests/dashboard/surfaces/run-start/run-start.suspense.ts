import { use } from "react";
import { vi } from "vitest";

export function suspendedRender() {
  const { promise } = Promise.withResolvers<never>();
  return vi.fn(function Suspend() {
    return use(promise);
  });
}
