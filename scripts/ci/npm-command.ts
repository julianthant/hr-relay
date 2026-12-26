import { dirname, join } from "node:path";

export function npmCommand(args: readonly string[]) {
  if (process.platform !== "win32") return { command: "npm", args };
  const cli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return { command: process.execPath, args: [cli, ...args] };
}
