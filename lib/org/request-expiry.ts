/** "10 Dec 2026, 14:05 UTC": the emails and the pages show the same time. */
export function requestExpiry(when: Date | string): string {
  const shown = new Date(when).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
  });
  return `${shown} UTC`;
}
