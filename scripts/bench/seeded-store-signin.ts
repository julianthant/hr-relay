import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { docsDemo } from "../../src/backend/app/config/demo-profile.js";
import { createProfileVerifiers } from "../../src/backend/storage/configuration/verifier-store.js";

const SIGNIN_FILE = ".relay-bench-signin";
const SeededSigninSchema = z.strictObject({ email: z.email(), password: z.uuid() });
export type SeededSignin = z.infer<typeof SeededSigninSchema>;

export function setSeededSignin(input: Readonly<{ directory: string; machineRoot: string; profileId: string }>): void {
  const signin = { email: docsDemo.email, password: randomUUID() };
  const change = createProfileVerifiers(input.machineRoot).prepareLoginChange(input.profileId, signin.email, signin.password, "password");
  change.swap();
  if (!change.landed()) throw new Error("seeded-store-signin-unchanged");
  writeFileSync(join(input.directory, SIGNIN_FILE), JSON.stringify(signin), { mode: 0o600, flag: "wx" });
}

export function readSeededSignin(directory: string): SeededSignin {
  const path = join(directory, SIGNIN_FILE);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() !== true || (stat.mode & 0o777) !== 0o600) throw new Error("seeded-store-signin-missing");
  return SeededSigninSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}
