import { z } from "zod";

const resource = "timing-window-mac2";
const session = z.object({ dispatch: z.string().min(1), terminal: z.string().min(1) });
const resources = z.object({ resources: z.array(z.object({
  resource: z.string(), host: z.string().nullable(), retired: z.boolean(), holder: z.object({ issue: z.int().positive() }).nullable(),
})) });
const leases = z.array(z.object({ issue: z.int(), role: z.string(), session: session.extend({ host: z.string() }) }));
const refusal = `speed-profile-custody-required: ${resource}`;

export function requireSpeedCustody(listing: unknown, active: unknown, caller: unknown): void {
  const owner = session.safeParse(caller);
  const held = resources.safeParse(listing).data?.resources.find(item => item.resource === resource && item.host === "mac2" && !item.retired);
  const lease = leases.safeParse(active).data?.find(item => item.issue === held?.holder?.issue && item.role === "coder");
  if (!owner.success || lease?.session.host !== "mac2" || lease.session.dispatch !== owner.data.dispatch || lease.session.terminal !== owner.data.terminal)
    throw new Error(refusal);
}

export async function verifySpeedCustody(): Promise<void> {
  const { FLEET_API_URL: base, FLEET_API_TOKEN: token, FLEET_DISPATCH_ID: dispatch, ORCA_TERMINAL_HANDLE: terminal } = process.env;
  if (!base || !token || !dispatch || !terminal || process.platform !== "darwin") throw new Error(refusal);
  const read = async (route: string): Promise<unknown> => {
    const response = await fetch(`${base}/api/${route}?repo=julianthant/hr-relay`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(refusal);
    return response.json();
  };
  try {
    const [listing, active] = await Promise.all([read("custody"), read("leases")]);
    requireSpeedCustody(listing, active, { dispatch, terminal });
  } catch (cause) { throw new Error(refusal, { cause }); }
}
