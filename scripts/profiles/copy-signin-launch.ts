import { fileURLToPath } from "node:url";
import { z } from "zod";
import { disposableProfileWorkspace, runtimeProfile } from "../../src/backend/app/config/runtime-isolation.js";
import { resolveCheckoutProfile } from "../dev/checkout-profile.js";

export const CopyProfileSchema = z.enum(["staging", "development"]);
export type CopyProfile = z.infer<typeof CopyProfileSchema>;

export class CopySigninError extends Error {
  constructor(code: string) { super(code); this.name = "CopySigninError"; }
}

interface SigninLaunchShape {
  readonly child: boolean;
  readonly named: string | undefined;
  readonly fixtureWorkspace: string | undefined;
  readonly fromCheckout: boolean;
}

const SIGNIN_USAGE = "Usage: tsx scripts/profiles/copy-signin.ts [staging|development] [--skip-queued-restore]";

function readSigninLaunch(args: readonly string[]): SigninLaunchShape | undefined {
  const child = args[0] === "--owned-backend";
  if (child) {
    if (args.length > 3) return undefined;
    return { child, named: args[1], fixtureWorkspace: args[2], fromCheckout: false };
  }
  if (args.length === 3 && args[1] === "--fixture-workspace") {
    return { child, named: args[0], fixtureWorkspace: args[2], fromCheckout: false };
  }
  if (args.length > 1) return undefined;
  return { child, named: args[0], fixtureWorkspace: undefined, fromCheckout: true };
}

function assertCopySigninReplay(profile: CopyProfile, fixtureWorkspace: string | undefined): void {
  if (profile !== "development" || runtimeProfile !== "development" || fixtureWorkspace !== undefined || disposableProfileWorkspace === undefined) {
    throw new CopySigninError("copy-signin-disposable-replay-required");
  }
}

function checkoutProfile(checkout: string, named: CopyProfile | undefined): CopyProfile {
  try { return resolveCheckoutProfile(checkout, named); }
  catch (error) { throw new CopySigninError(`copy-signin-checkout-refused: ${error instanceof Error ? error.message : String(error)}`); }
}

export function parseCopySigninLaunch(argv: readonly string[], checkout = fileURLToPath(new URL("../..", import.meta.url))) {
  const skipQueuedRestore = argv.at(-1) === "--skip-queued-restore";
  const shape = readSigninLaunch(skipQueuedRestore ? argv.slice(0, -1) : argv);
  if (shape === undefined) throw new CopySigninError(SIGNIN_USAGE);
  const named = CopyProfileSchema.safeParse(shape.named).data;
  if (shape.named !== undefined && named === undefined) throw new CopySigninError(SIGNIN_USAGE);
  const profile = shape.fromCheckout ? checkoutProfile(checkout, named) : named;
  if (profile === undefined) throw new CopySigninError(SIGNIN_USAGE);
  if (named !== undefined && named !== profile) throw new CopySigninError(`copy-signin-profile-mismatch: ${checkout} is ${profile}`);
  if (skipQueuedRestore) assertCopySigninReplay(profile, shape.fixtureWorkspace);
  return { profile, child: shape.child, fixtureWorkspace: shape.fixtureWorkspace, skipQueuedRestore };
}
