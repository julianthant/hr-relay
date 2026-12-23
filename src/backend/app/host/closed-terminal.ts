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
