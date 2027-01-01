export function reachedHooks() {
  const hooks: { name: string; reached: number; errors: unknown[] }[] = [];

  function hook(name: string, work: () => void, end?: string | Error) {
    const record = { name, reached: 0, errors: [] as unknown[] };
    hooks.push(record);
    return () => {
      record.reached += 1;
      try {
        work();
      } catch (error) {
        record.errors.push(error);
        throw error;
      }
      if (end !== undefined) throw typeof end === "string" ? new Error(end) : end;
    };
  }

  function assertReached(): void {
    const problems = hooks.splice(0).flatMap(({ name, reached, errors }) =>
      reached === 0 ? [new Error(`The test hook "${name}" was never reached.`)] : errors);
    if (problems.length > 0) throw new AggregateError(problems, "A test hook failed or was never reached.");
  }

  return { hook, assertReached };
}
