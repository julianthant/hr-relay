import assert from "node:assert/strict";
import { it } from "vitest";
import { fakeLoginPage } from "./fake-login-page.js";

it("consumes one scripted destination per URL wait in order", async () => {
  const steps = ["https://example.test/first", "https://example.test/second"];
  const login = fakeLoginPage({ url: "https://example.test/", settlesTo: steps });
  for (const destination of steps) {
    await login.page.waitForURL(url => url.href === destination);
    assert.equal(login.url(), destination);
  }
  await assert.rejects(login.page.waitForURL(() => true), /timed out/u);
});
