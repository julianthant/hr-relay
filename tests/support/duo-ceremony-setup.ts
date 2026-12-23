import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, vi } from "vitest";
import { closeDuoCeremonyFixtures } from "./helpers/duo-ceremony-cleanup.js";
import { scaledMs, TEST_TIME_SCALE } from "./time-scale.js";

vi.mock("@napi-rs/keyring", async () => {
  const { FakeKeyringEntry } = await import("./helpers/credential-keychain-fake.js");
  return { Entry: FakeKeyringEntry };
});

const keychainPreload = pathToFileURL(join(import.meta.dirname, "helpers", "credential-keychain-process-preload.mjs")).href;
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${keychainPreload}`;

afterEach(closeDuoCeremonyFixtures);

if (TEST_TIME_SCALE !== 1) {
  const waitFor = vi.waitFor.bind(vi), waitUntil = vi.waitUntil.bind(vi);
  const stretched = (options: number | { timeout?: number; interval?: number } | undefined) => {
    const given = typeof options === "number" ? { timeout: options } : options ?? {};
    return { ...given, timeout: scaledMs(given.timeout ?? 1000) };
  };
  vi.waitFor = ((callback, options) => waitFor(callback, stretched(options)));
  vi.waitUntil = ((callback, options) => waitUntil(callback, stretched(options)));
}

if (typeof window !== "undefined" && !("ResizeObserver" in window)) {
  Object.assign(globalThis, { ResizeObserver: class { observe(): void {} unobserve(): void {} disconnect(): void {} } });
}
