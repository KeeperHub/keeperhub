const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

const pad = (value: number): string => String(value).padStart(2, "0");

/**
 * "10 Dec 2026, 14:05 UTC", built by hand so the server-sent email and every
 * browser spell the month the same way.
 */
export function requestExpiry(when: Date | string): string {
  const date = new Date(when);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}
