/** "10 Dec 2026" in UTC: the emails and the pages show the same day. */
export function requestDay(when: Date | string): string {
  return new Date(when).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}
