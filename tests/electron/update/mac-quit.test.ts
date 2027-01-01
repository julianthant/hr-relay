import { expect, it, vi } from "vitest";
import { requestIdleMacQuit } from "../../../electron/update/mac-quit.js";
import { ApplicationCommandRequestSchema } from "../../../src/rules/commands/commands.js";

const origin = "http://127.0.0.1:3941";
const credential = "fixture-session";
const runtime = { runtimeGeneration: 4, state: "ready", pause: "running", update: "installer-unavailable" };

function readCommand({ body }: RequestInit) {
  if (typeof body !== "string") throw new Error("Expected a JSON quit command.");
  return ApplicationCommandRequestSchema.parse(JSON.parse(body));
}

it("never requests quit for an active run", async () => {
  const fetchLocal = vi.fn(async () => Response.json({ ...runtime,
    targets: [{ runId: "53a669c0-ea51-4229-a89f-394f24e2d6ad", expectedVersion: 1 }] }));
  await expect(requestIdleMacQuit({ origin, credential, fetchLocal })).resolves.toBe(false);
  expect(fetchLocal).toHaveBeenCalledTimes(1);
});

it("leaves the quit to the operator when a saved record is damaged", async () => {
  const fetchLocal = vi.fn(async () => Response.json({ unreadableWriteRunId: "53a669c0-ea51-4229-a89f-394f24e2d6ad" }));
  await expect(requestIdleMacQuit({ origin, credential, fetchLocal })).resolves.toBe(false);
  expect(fetchLocal).toHaveBeenCalledExactlyOnceWith(`${origin}/api/v1/application-lifecycle?quit=1`, expect.anything());
});

it("requires the backend to accept the zero-target quit after checking idle", async () => {
  const fetchLocal = vi.fn(async (_url: string, _options: RequestInit) => Response.json({ ...runtime, targets: [] }));
  fetchLocal.mockResolvedValueOnce(Response.json({ ...runtime, targets: [] }));
  fetchLocal.mockResolvedValueOnce(Response.json({}, { status: 422 }));
  await expect(requestIdleMacQuit({ origin, credential, fetchLocal })).resolves.toBe(false);
  const [url, request] = fetchLocal.mock.calls[1];
  expect(url).toBe(`${origin}/api/v1/commands`);
  expect(readCommand(request)).toMatchObject({ family: "application", type: "pause-all-and-quit",
    target: { runtimeGeneration: 4 }, payload: { targets: [], confirmed: true } });
});

it("accepts the applied quit receipt for this command and runtime", async () => {
  const fetchLocal = async (url: string, request: RequestInit) => {
    if (url.endsWith("/application-lifecycle?quit=1")) return Response.json({ ...runtime, targets: [] });
    const { commandId } = readCommand(request);
    return Response.json({ state: "applied", commandId, affectedTargets: [{ family: "application", runtimeGeneration: 4 }] });
  };
  await expect(requestIdleMacQuit({ origin, credential, fetchLocal })).resolves.toBe(true);
});
