import { expect, it, vi } from "vitest";
import { prepareSelectedContext, type OpenedSelectedAuthority } from "../../../src/backend/profiles/selected-context-preparation.js";

function opened(close = vi.fn()): OpenedSelectedAuthority {
  return { database: { close }, slowOperations: { hook: vi.fn(), attach: vi.fn() } } as unknown as OpenedSelectedAuthority;
}

it("clears the opening when the context is composed and reuses the composed context", async () => {
  const entry: { context?: string; contextOpening?: Promise<string> } = {};
  const open = vi.fn(() => Promise.resolve(opened()));
  const compose = vi.fn(() => { entry.context = "context"; return "context"; });
  const opening = prepareSelectedContext(entry, open, compose);
  expect(entry.contextOpening).toBe(opening);
  expect(await opening).toBe("context");
  expect(entry.contextOpening).toBeUndefined();
  expect(await prepareSelectedContext(entry, open, compose)).toBe("context");
  expect(open).toHaveBeenCalledTimes(1);
});

it("closes the opened authority and rethrows when composing the context fails", async () => {
  const entry: { context?: string; contextOpening?: Promise<string> } = {};
  const close = vi.fn();
  const refusal = new Error("profile-session-stale");
  await expect(prepareSelectedContext(entry, () => Promise.resolve(opened(close)), () => { throw refusal; })).rejects.toBe(refusal);
  expect(close).toHaveBeenCalledTimes(1);
  expect(entry.contextOpening).toBeUndefined();
});

it("leaves nothing to close when the open itself is refused", async () => {
  const entry: { context?: string; contextOpening?: Promise<string> } = {};
  const refusal = new Error("failed to open authority database");
  const compose = vi.fn();
  await expect(prepareSelectedContext(entry, () => Promise.reject(refusal), compose)).rejects.toBe(refusal);
  expect(compose).not.toHaveBeenCalled();
  expect(entry.contextOpening).toBeUndefined();
});
