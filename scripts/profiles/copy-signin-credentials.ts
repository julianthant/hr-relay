import { dirname } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { noSymlinkAncestry, readPrivateFile } from "../../src/backend/storage/configuration/credential-safe-file.js";

const SignInCredentialsSchema = z.strictObject({
  RELAY_EMAIL: z.string().min(1),
  RELAY_PASSWORD: z.string().min(1),
  UCPATH_USERNAME: z.string().min(1),
  UCPATH_PASSWORD: z.string().min(1),
});
export type SignInCredentials = z.infer<typeof SignInCredentialsSchema>;

export class CopySigninError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "CopySigninError";
  }
}

export function readCopySigninCredentials(path: string): SignInCredentials {
  let file: ReturnType<typeof readPrivateFile>;
  try {
    if (noSymlinkAncestry(dirname(path), new Map())) file = readPrivateFile(path, { label: "launcher", maxBytes: 8192 });
  } catch {
    throw new CopySigninError("copy-signin-env-unavailable");
  }
  if (file === undefined || (Number(file.stat.mode) & 0o7777) !== 0o600) {
    throw new CopySigninError("copy-signin-env-unavailable");
  }
  try {
    return SignInCredentialsSchema.parse(parseEnv(file.bytes.toString("utf8")));
  } catch {
    throw new CopySigninError("copy-signin-env-invalid");
  }
}
