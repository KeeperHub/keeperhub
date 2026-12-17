/** One schedule occurrence's idempotency key; the app looks its run up by it. */
export function scheduleDispatchKey(
  scheduleId: string,
  occurrence: Date,
): string {
  return `schedule:${scheduleId}:${occurrence.toISOString()}`;
}
