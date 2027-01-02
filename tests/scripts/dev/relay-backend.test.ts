import assert from "node:assert/strict";
import { it } from "vitest";
import { relayBackendFailure, relayFailureReason, runRelayBackend } from "../../../scripts/dev/relay-backend.js";
import { StorageMaintenanceCustodyUnavailableError } from "../../../src/backend/storage/maintenance/custody-availability.js";

it("reports a stop only after the entire bootstrap has settled", async () => {
  let finish: (() => void) | undefined;
  let settled = false;
  const drain = new Promise<void>(resolve => { finish = resolve; });
  const pending = runRelayBackend(() => drain).then(result => { settled = true; return result; });
  await Promise.resolve();
  assert.equal(settled, false);
  finish?.();
  assert.deepEqual(await pending, { type: "relay-dashboard-stopped", state: "clean" });
});

it("reports public failure reasons without exposing arbitrary error text", () => {
  assert.match(relayFailureReason(new Error("relay-microsoft-edge-not-found")), /Microsoft Edge was not found/u);
  assert.match(relayFailureReason(new Error("dashboard bundle refused: private-input; run command")), /Run npm run web:build/u);
  assert.match(relayFailureReason(Object.assign(new Error("private-port-context"), { code: "EADDRINUSE" })), /port is already in use/u);
  assert.equal(relayFailureReason(new Error("private-password-value")).includes("private-password-value"), false);
});

it("limits backend causes to known names, codes and fixed Relay codes without their paths", () => {
  const inner = Object.assign(new Error("fixed-layout-directory-unsafe"), { code: "EPERM" });
  const outer = Object.assign(new Error("private-password-value", { cause: inner }), { name: "PrivateAccount", code: "PRIVATE_TOKEN" });
  inner.cause = outer;
  assert.deepEqual(relayBackendFailure(outer), {
    type: "relay-dashboard-failed", reason: relayFailureReason(outer),
    causes: [{ name: "Error" }, { name: "Error", code: "EPERM", message: "fixed-layout-directory-unsafe" }],
  });
  const deep = new Error("outer", { cause: new Error("middle", { cause: new Error("inner", { cause: outer }) }) });
  assert.equal(relayBackendFailure(deep).causes?.length, 4);
  const wrapped = Object.assign(new Error("private path", { cause: new Error("fixed-layout-directory-unsafe: private path") }),
    { code: "STORAGE_FIXED_LAYOUT_REFUSED" });
  assert.deepEqual(relayBackendFailure(wrapped).causes, [{ name: "Error", code: wrapped.code }, { name: "Error", message: "fixed-layout-directory-unsafe" }]);
});

it("distinguishes display and private directory failures without copying command output or paths", () => {
  const display = new Error("powershell reported a display resolution in an unrecognized shape");
  const command = Object.assign(new Error("private command", { cause: display }), { code: 1 });
  const path = Object.assign(new Error("private path", { cause: command }), { name: "WindowsPrivatePathError", reason: "native-open-failed" });
  assert.deepEqual(relayBackendFailure(path).causes, [
    { name: "WindowsPrivatePathError", detail: "native-open-failed" }, { name: "Error", code: 1 }, { name: "Error", detail: "host-display-probe-failed" },
  ]);
  const stopped = Object.assign(new Error("private command"), { code: null, killed: true, signal: "SIGTERM" });
  assert.deepEqual(relayBackendFailure(stopped).causes, [{ name: "Error", detail: "command-stopped" }]);
});

it("classifies only the bare backup custody refusal as an expected stop", async () => {
  assert.deepEqual(await runRelayBackend(async () => { throw new StorageMaintenanceCustodyUnavailableError("backup"); }),
    { type: "relay-dashboard-stopped", state: "backup-unavailable" });
  class DerivedRefusal extends StorageMaintenanceCustodyUnavailableError {}
  const caused = new StorageMaintenanceCustodyUnavailableError("backup");
  Object.defineProperty(caused, "cause", { value: new Error("closure failed") });
  for (const failure of [caused, new DerivedRefusal("backup"), new StorageMaintenanceCustodyUnavailableError("restore"),
    new AggregateError([new StorageMaintenanceCustodyUnavailableError("backup")]),
    Object.assign(new Error("spoof"), { code: "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE" }), new Error("write failed")]) {
    await assert.rejects(runRelayBackend(async () => { throw failure; }), error => error === failure);
  }
});
