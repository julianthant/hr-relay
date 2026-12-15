const interruptions = new WeakSet<object>();

export function isAdmissionInterruption(error: unknown): boolean {
  return typeof error === "object" && error !== null && interruptions.has(error);
}

export function noteInterruption(interrupt: () => void): () => void {
  return () => {
    try { interrupt(); }
    catch (error) {
      if (typeof error === "object" && error !== null) interruptions.add(error);
      throw error;
    }
  };
}

export function refusalOf(check: () => void): unknown {
  try {
    check();
    return undefined;
  } catch (refusal) {
    return refusal;
  }
}
