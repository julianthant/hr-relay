import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { isNativeKoffi } from "./windows-path-security.js";

export function volume(path: string): bigint {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() && !stat.isDirectory()) throw new Error("witness-volume-unverified");
  return stat.dev;
}

function loadFcntl() {
  const native: unknown = createRequire(import.meta.url)("koffi");
  if (!isNativeKoffi(native)) throw new Error("witness-native-bridge-unavailable");
  return native.load("/usr/lib/libSystem.B.dylib").func("int fcntl(int fd, int command, ...)");
}

let call: ReturnType<typeof loadFcntl> | undefined;
export function fcntl(fd: number, command: number): unknown {
  call ??= loadFcntl();
  return call(fd, command, "int", 0);
}
