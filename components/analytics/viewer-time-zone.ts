/** The viewer's IANA zone, or UTC where the runtime will not name one. */
export function viewerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
