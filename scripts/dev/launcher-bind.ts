import { createServer, type Server } from "node:net";
import { runtimeBranch } from "../../src/backend/app/config/launch-workspace.js";
import { readRuntimeProfile } from "../../src/models/config/secrets.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";

const runtimeProfile = readRuntimeProfile();

export function profileLauncherPort(): number { return runtimeBranch?.binding.launcherLockPort ?? runtimeProfiles[runtimeProfile].launcherLockPort; }

export async function bindLauncherLock(port: number): Promise<Server | undefined> {
  const server = createServer(socket => { socket.destroy(); });
  return new Promise((resolve, reject) => {
    server.once("error", error => { if ("code" in error && error.code === "EADDRINUSE") resolve(undefined); else reject(error); });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => { resolve(server); });
  });
}

export function holdsLauncherBind(server: Server, port: number): boolean {
  const address = server.address();
  return server.listening && address !== null && typeof address !== "string" && address.port === port;
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve(); }); });
}
