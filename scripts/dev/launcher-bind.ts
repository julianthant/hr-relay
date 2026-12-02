import { createServer, type Server } from "node:net";
import { runtimeProfile } from "../../src/backend/app/config/runtime-isolation.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";

/** This profile's launcher bind port: one Relay start, and one bundle build, per profile at a time. */
export function profileLauncherPort(): number { return runtimeProfiles[runtimeProfile].launcherLockPort; }

/**
 * The launcher owns broker.json for as long as it holds this exclusive loopback bind; the OS releases it when the
 * process dies, so a launcher that gets the bind may discard any broker left behind. Undefined when another process holds it.
 */
export async function bindLauncherLock(port: number): Promise<Server | undefined> {
  const server = createServer(socket => { socket.destroy(); });
  return new Promise((resolve, reject) => {
    server.once("error", error => { if ("code" in error && error.code === "EADDRINUSE") resolve(undefined); else reject(error); });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => { resolve(server); });
  });
}

/** Whether this process's server is the live bind on the port. */
export function holdsLauncherBind(server: Server, port: number): boolean {
  const address = server.address();
  return server.listening && address !== null && typeof address !== "string" && address.port === port;
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve(); }); });
}
