export interface SigninLaunchShape {
  readonly child: boolean;
  readonly named: string | undefined;
  readonly fixtureWorkspace: string | undefined;
  readonly fromCheckout: boolean;
}

export function readSigninLaunch(args: readonly string[]): SigninLaunchShape | undefined {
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
