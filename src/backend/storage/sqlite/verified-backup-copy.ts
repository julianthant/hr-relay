import type { RuntimeAdmission } from "../admission/admission.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";

export function withVerifiedBackupCopy<T>(copy: RuntimeAdmission, inspect: (copy: RuntimeAdmission) => T): T {
  let result: { value: T } | { error: unknown };
  try { result = { value: inspect(copy) }; }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission: copy });
    result = { error };
  }
  try { copy.release(); }
  catch (error) {
    throw retainAuthoritySourceClosure("error" in result ? [result.error, error] : [error], { admission: copy });
  }
  if ("error" in result) throw result.error;
  return result.value;
}
