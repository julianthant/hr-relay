import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import type { WorkerBrowserResource } from "../../../workflow-kit/session.js";
import { BrowserPresentationModeSchema } from "../../../models/run/envelope.js";
import { SessionNeedSchema } from "../../../models/sessions/session.js";
import { heldResource, closureUnproved, type SessionRegistry } from "./session-registry.js";
import type { SessionAcquisition } from "./session-acquisition.js";

export function assertControlTarget(registry: SessionRegistry, sessionId: string): WorkerBrowserResource {
  if (registry.controlInFlight || registry.runConfigFingerprint !== undefined || registry.acquiring()
    || [...registry.systems.values()].some(session => session.turn !== undefined) || registry.closingReason !== undefined) throw new WorkerControlRefusal("worker-browser-busy");
  const session = [...registry.systems.values()].find(candidate => heldResource(candidate)?.sessionId === sessionId);
  const resource = session === undefined ? undefined : heldResource(session);
  if (session === undefined || resource === undefined) throw new WorkerControlRefusal("worker-browser-session-unavailable");
  if (closureUnproved(session.state)) throw new WorkerControlRefusal("worker-browser-unproven-close");
  if (resource.browserMode === undefined) throw new WorkerControlRefusal("worker-browser-retained-settings-unavailable");
  return resource;
}

export async function controlBrowser(registry: SessionRegistry, acquisition: SessionAcquisition, input: { type: "refresh-browser" | "reopen-browser"; sessionId: string; signal: AbortSignal }): Promise<WorkerBrowserResource> {
  const { type, sessionId, signal } = input;
  const resource = assertControlTarget(registry, sessionId);
  const retained = registry.session(resource.system).browser;
  if (retained === undefined) throw new WorkerControlRefusal("worker-browser-retained-settings-unavailable");
  registry.controlInFlight = true;
  const current = { factory: registry.factory, acquireMs: registry.acquireDeadlineMs, duo: registry.duoCeremony, defaultMode: registry.defaultBrowserMode };
  try {
    registry.apply(resource.system, { type: "lease" });
    return await registry.withSystemTurn(resource.system, signal, async () => {
      registry.observe(resource.system, resource);
      if (type === "refresh-browser") {
        await resource.reset({ signal });
        registry.observeAndApply(resource.system, resource, { type: "reset" });
        registry.emit({ type: "browser-session:reset", system: resource.system, sessionId: resource.sessionId });
        return resource;
      }
      await registry.closeSystem(resource.system, "operator-reopen");
      registry.factory = retained.factory;
      registry.acquireDeadlineMs = retained.acquireMs;
      registry.duoCeremony = retained.duo;
      registry.defaultBrowserMode = retained.defaultMode;
      const replacement = await acquisition.acquire({
        need: SessionNeedSchema.parse({ system: resource.system, session: "reuse-worker", access: "read", ...(resource.acceptDownloads ? { acceptDownloads: true } : {}), ...(resource.exclusive ? { exclusive: true } : {}) }),
        instance: resource.instance, configFingerprint: resource.configFingerprint, browserMode: BrowserPresentationModeSchema.parse(resource.browserMode), signal,
      }, resource.sessionId);
      if (replacement.sessionId === resource.sessionId || replacement.profileDirectory !== resource.profileDirectory) {
        await registry.closeSystem(replacement.system, "poisoned");
        throw new Error("worker-browser-replacement-identity-mismatch");
      }
      return replacement;
    });
  } catch (error) {
    const session = registry.session(resource.system);
    const remaining = heldResource(session);
    if (remaining !== undefined) {
      if (!closureUnproved(session.state)) registry.apply(resource.system, { type: "poison" });
      registry.observe(resource.system, remaining);
    }
    throw error;
  } finally {
    registry.factory = current.factory;
    registry.acquireDeadlineMs = current.acquireMs;
    registry.duoCeremony = current.duo;
    registry.defaultBrowserMode = current.defaultMode;
    registry.controlInFlight = false;
  }
}
