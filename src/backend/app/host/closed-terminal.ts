import type { EventEmitter } from "node:events";

export const TERMINAL_CLOSE_SIGNALS: readonly "SIGHUP"[] = process.platform === "win32" ? [] : ["SIGHUP"];

function ignoreClosedOutput(this: NodeJS.WriteStream, error: NodeJS.ErrnoException): void {
  if (error.code === "EPIPE" || (error.code === "EIO" && this.isTTY)) return;
  throw error;
}

export function ignoreClosedStandardOutputs(): void {
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream.listeners("error").includes(ignoreClosedOutput)) stream.on("error", ignoreClosedOutput);
  }
}

export function onTerminalStop(stop: () => void, signals: EventEmitter = process): () => void {
  ignoreClosedStandardOutputs();
  const names = ["SIGINT", "SIGTERM", ...TERMINAL_CLOSE_SIGNALS];
  for (const name of names) signals.on(name, stop);
  return () => {
    for (const name of names) signals.removeListener(name, stop);
  };
}
