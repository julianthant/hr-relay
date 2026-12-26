import { realpathSync, statSync } from "node:fs";
import { win32 } from "node:path";
import { windowsLocalDrive } from "../../storage/windows-private-path.js";

export function canonicalWindowsFolder(local: string): boolean {
  const parts = local.slice(3).split("\\");
  return /^[a-z]:\\/iu.test(local) && win32.resolve(local) === local && !parts.some(part => {
    const base = part.split(".")[0].replace(/ +$/u, "");
    return part === "" || part.startsWith(" ") || /[. ]$/u.test(part) || /[<>:"/|?*]/u.test(part)
      || [...part].some(character => character.charCodeAt(0) < 32)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(base);
  });
}

function resolveDirectory(local: string): string | undefined {
  if (!statSync(local, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  return realpathSync.native(local);
}

export function existingWindowsLocalFolder(local: string, localDrive = windowsLocalDrive, resolveFolder = resolveDirectory): boolean {
  if (!canonicalWindowsFolder(local)) return false;
  const root = win32.parse(local).root;
  if (!localDrive(root)) return false;
  const target = resolveFolder(local);
  if (target === undefined) return false;
  const targetRoot = win32.parse(target).root;
  return canonicalWindowsFolder(target) && (root === targetRoot || localDrive(targetRoot));
}
