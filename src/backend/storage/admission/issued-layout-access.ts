import type { FixedLayoutActivation } from "../maintenance/fixed-layout.js";
import type { LayoutFiles } from "../maintenance/layout-files.js";
import type { RuntimeAdmission } from "./admission.js";
import { requireRuntimeAdmission } from "./admission-identity.js";

type LayoutAccess = () => Readonly<{ activation: FixedLayoutActivation; files: LayoutFiles }> | undefined;
const readers = new WeakMap<RuntimeAdmission, LayoutAccess>();

export function bindIssuedLayoutAccess(admission: RuntimeAdmission, read: LayoutAccess): void {
  if (readers.has(admission)) throw new Error("layout-access-already-bound");
  readers.set(admission, read);
}

export function readIssuedLayoutAccess(admission: RuntimeAdmission | undefined) {
  const issued = requireRuntimeAdmission(admission);
  const read = readers.get(issued);
  if (read === undefined) throw new Error("layout-access-unissued");
  return read();
}
