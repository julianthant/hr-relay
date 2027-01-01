import { createHash } from "node:crypto";

export function browserOwnerArgument(pid: number, startToken: string, directory: string) {
  const digest = createHash("sha256").update(JSON.stringify([startToken, directory])).digest("hex");
  return `--relay-browser-owner=${pid}:${digest}`;
}
