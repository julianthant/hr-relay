import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import type { PrivacyRule } from "./private-path.js";

export class WindowsPrivatePathError extends Error {
  readonly code = "WINDOWS_PRIVATE_PATH_REFUSED";
  constructor(readonly reason: string) {
    super(ERROR_CATALOG.WINDOWS_PRIVATE_PATH_REFUSED.text);
    this.name = "WindowsPrivatePathError";
  }
}

export function requireFact(value: unknown, reason: string): asserts value {
  if (!value) throw new WindowsPrivatePathError(reason);
}

export interface WindowsAce { readonly type: number; readonly flags: number; readonly mask: number; readonly sid: string }
export interface WindowsSecurity {
  readonly owner: string;
  readonly directory: boolean;
  readonly aces: readonly WindowsAce[];
}
const SYSTEM = "S-1-5-18", ADMINISTRATORS = "S-1-5-32-544";
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const FULL = 0x1f01ff, READ = 0x120089, WRITE = 0x120116, EXECUTE = 0x1200a0;

function accessMask(mask: number): number {
  let result = mask & 0x0fffffff;
  if (mask & 0x80000000) result |= READ;
  if (mask & 0x40000000) result |= WRITE;
  if (mask & 0x20000000) result |= EXECUTE;
  if (mask & 0x10000000) result |= FULL;
  requireFact((result & ~FULL) === 0, "unsupported-access-mask");
  return result;
}

function allowedAccess(rule: PrivacyRule, directory: boolean): number {
  if (rule === "ancestor") return READ | EXECUTE | (directory ? 4 : 0);
  return rule === "group-write" || rule === "owner-write-only" ? READ | EXECUTE : 0;
}

function rejectsOwnerAccess(security: WindowsSecurity, rule: PrivacyRule, ownerAccess: number): boolean {
  if (security.aces.length === 0) return true;
  if (["file-0600", "directory-0700", "private-read-write"].includes(rule)) {
    const required = security.directory ? 0x27 : 3;
    if ((ownerAccess & required) !== required) return true;
  }
  if (rule === "file-0400" && ((ownerAccess & 1) === 0 || (ownerAccess & 0x116) !== 0)) return true;
  return rule === "owner-write-only" && (ownerAccess & 2) === 0;
}

function rejectsOwner(security: WindowsSecurity, current: string, rule: PrivacyRule, ancestors: Set<string>): boolean {
  if (rule === "directory-0700" && !security.directory
    || ["file-0600", "file-0400"].includes(rule) && security.directory) return true;
  return rule === "ancestor" ? !ancestors.has(security.owner) : security.owner !== current;
}

export function windowsSecurityRejects(security: WindowsSecurity, current: string, rule: PrivacyRule, inheritance = false): boolean {
  const trusted = new Set([current, SYSTEM, ADMINISTRATORS]);
  const ancestors = new Set([...trusted, TRUSTED_INSTALLER]);
  if (rejectsOwner(security, current, rule, ancestors)) return true;
  const permitted = rule === "ancestor" ? ancestors : trusted;
  let ownerAccess = 0;
  for (const ace of security.aces) {
    requireFact(ace.type === 0 && (ace.flags & ~0x1f) === 0, "unsupported-ace");
    const mask = accessMask(ace.mask);
    const effective = (ace.flags & 8) === 0;
    if (effective && ace.sid === current) ownerAccess |= mask;
    if (!effective && (!inheritance || (ace.flags & 3) === 0)) continue;
    if (permitted.has(ace.sid)) continue;
    if (rule === "owner" && !inheritance) continue;
    if ((mask & ~allowedAccess(rule, security.directory)) !== 0) return true;
  }
  return rejectsOwnerAccess(security, rule, ownerAccess);
}

export function parseWindowsSid(bytes: Buffer): string {
  requireFact(bytes.length >= 8 && bytes[0] === 1 && bytes[1] <= 15
    && bytes.length === 8 + bytes[1] * 4, "malformed-sid");
  return `S-1-${bytes.readUIntBE(2, 6)}${Array.from({ length: bytes[1] }, (_, i) => `-${bytes.readUInt32LE(8 + 4 * i)}`).join("")}`;
}

export function parseWindowsAcl(bytes: Buffer): WindowsAce[] {
  requireFact(bytes.length >= 8 && [2, 4].includes(bytes[0]) && bytes.readUInt16LE(2) === bytes.length, "malformed-dacl");
  const aces: WindowsAce[] = [];
  let offset = 8;
  for (let index = 0; index < bytes.readUInt16LE(4); index++) {
    requireFact(offset + 8 <= bytes.length, "truncated-ace");
    const size = bytes.readUInt16LE(offset + 2);
    requireFact(size >= 16 && size % 4 === 0 && offset + size <= bytes.length, "malformed-ace-size");
    requireFact(bytes[offset] === 0 && (bytes[offset + 1] & ~0x1f) === 0, "unsupported-ace");
    aces.push({ type: bytes[offset], flags: bytes[offset + 1], mask: bytes.readUInt32LE(offset + 4),
      sid: parseWindowsSid(bytes.subarray(offset + 8, offset + size)) });
    offset += size;
  }
  requireFact(offset <= bytes.length, "malformed-dacl-extent");
  return aces;
}

export function exact(value: number | bigint): bigint {
  requireFact(typeof value === "bigint" || Number.isSafeInteger(value), "unsafe-numeric-identity");
  return BigInt(value);
}

export const NATIVE_BRIDGE_VERSION = "3.3.8";
type NativeKoffi = Pick<typeof import("koffi"), "version" | "load" | "decode" | "array" | "address">;
export function isNativeKoffi(value: unknown): value is NativeKoffi {
  return typeof value === "object" && value !== null && Reflect.get(value, "version") === NATIVE_BRIDGE_VERSION
    && ["load", "decode", "array", "address"].every(name => typeof Reflect.get(value, name) === "function");
}
