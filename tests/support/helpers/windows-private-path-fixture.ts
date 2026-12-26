import assert from "node:assert/strict";
import type { loadNative } from "../../../src/backend/storage/windows-native-path.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

export function setWindowsFixtureAcl(path: string, broad = false): void {
  const parts = relative(realpathSync.native(tmpdir()), path).split(sep);
  if (isAbsolute(parts.join(sep)) || !/^relay-native-private-[A-Za-z0-9]+$/u.test(parts[0] ?? "") || parts.includes("..")) {
    throw new Error("native-fixture-path-refused");
  }
  const input = Buffer.from(JSON.stringify({ path, broad })).toString("base64");
  const script = `
$inputData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${input}')) | ConvertFrom-Json
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$before = [System.IO.Directory]::GetAccessControl($inputData.path, [System.Security.AccessControl.AccessControlSections]::Owner)
if ($before.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'native-fixture-owner-refused' }
$security = New-Object System.Security.AccessControl.DirectorySecurity
$security.SetAccessRuleProtection($true, $false)
foreach ($principal in @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')) {
  $identity = New-Object System.Security.Principal.SecurityIdentifier($principal)
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
  $security.AddAccessRule($rule)
}
if ($inputData.broad) {
  $identity = New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, 'Modify', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
  $security.AddAccessRule($rule)
}
[System.IO.Directory]::SetAccessControl($inputData.path, $security)
$sections = [System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner
$after = [System.IO.Directory]::GetAccessControl($inputData.path, $sections)
if ($after.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or !$after.AreAccessRulesProtected) { throw 'native-fixture-acl-persistence-unproved' }
`;
  execFileSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { stdio: "pipe" });
}

export function createWindowsPrivateFixture() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "relay-native-private-"));
  setWindowsFixtureAcl(root);
  return { root, close: () => rmSync(root, { recursive: true }) };
}

export function holdMappedView(kernel: ReturnType<typeof loadNative>["kernel"], file: string) {
  const open = kernel.func("void * __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const create = kernel.func("void * __stdcall CreateFileMappingW(void *, void *, uint32, uint32, uint32, str16)");
  const map = kernel.func("void * __stdcall MapViewOfFile(void *, uint32, uint32, uint32, size_t)");
  const unmap = kernel.func("int __stdcall UnmapViewOfFile(void *)");
  const handle: unknown = open(file, 0x80000000, 7, null, 3, 0, null);
  const section: unknown = create(handle, null, 2, 0, 0, null);
  assert.equal(close(handle), 1);
  assert.ok(section);
  const view: unknown = map(section, 4, 0, 0, 0);
  assert.equal(close(section), 1);
  assert.ok(view);
  return () => assert.equal(unmap(view), 1);
}
