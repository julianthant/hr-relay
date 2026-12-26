import type { FixedLayoutPublication } from "./installation.js";
import type { RuntimeLifetimeLock } from "./lifetime-lock.js";

type Publish = (consume: () => void) => string;
const publications = new WeakMap<FixedLayoutPublication, { lifetime: RuntimeLifetimeLock; publish: Publish }>();

export function issuePublication(operationId: string, lifetime: RuntimeLifetimeLock, publish: Publish): FixedLayoutPublication {
  const proof = Object.freeze({ operationId });
  publications.set(proof, { lifetime, publish });
  return proof;
}

export function consumeFixedLayoutPublication(proof: FixedLayoutPublication, lifetime: RuntimeLifetimeLock): string {
  const source = publications.get(proof);
  if (!source || source.lifetime !== lifetime) throw new Error("runtime-control: fixed-layout-publication-unissued");
  return source.publish(() => { publications.delete(proof); });
}
