// No imports, so light modules can bound a read without the bundles' graph.

/** A read was still out at its deadline: its answer is ignored. */
export class DeadlinePassedError extends Error {
  override readonly name = "DeadlinePassedError" as const;
}

/**
 * `work`, or a DeadlinePassedError once `deadline` (epoch ms) passes first.
 * Past the deadline, only an answer already settled gets through.
 */
export async function beforeDeadline<T>(
  work: Promise<T>,
  deadline: number
): Promise<T> {
  // A read still out at the deadline must not surface as an unhandled rejection.
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DeadlinePassedError("Deadline passed")),
      Math.max(0, deadline - Date.now())
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
